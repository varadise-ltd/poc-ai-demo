<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { auth } from '../auth'
import {
  canManageModels,
  listCameras as apiListCameras,
  listOrganizations,
  listScripts as apiListScripts,
  redactUrl,
  type OrganizationRecord,
} from '../api'
import {
  addStreamCamera,
  availableStreamCameras,
  cameraRun,
  loadAllCameraRuns,
  loadDeletedScripts,
  loadScriptCameraRuns,
  loadScripts,
  removeScriptRecord,
  restoreScriptRecord,
  removeStreamCamera,
  scriptHasRunningCamera,
  scriptOutput,
  setActiveOrgId,
  store,
  toggleCameraRun,
  toggleRun,
} from '../store'
import type { Camera, Script } from '../types'
import ControlModal from './modals/ControlModal.vue'
import ScriptDetailModal from './modals/ScriptDetailModal.vue'

const controlSelected = computed(() =>
  store.scripts.find((s) => s.id === store.controlSelectedId),
)

// 行展开：显示该 AI model 的相机与 AI cam 输出串流（index 框架的 stream-map 融合到列表里）
const controlExpanded = ref<Record<string, boolean>>({})
// 每个 AI model 的「+ Add camera」下拉当前选中项
const streamAddSelection = ref<Record<string, string>>({})
// Run/Stop 请求进行中的相机（key = `${scriptId}::${camera}`）。点击后立即置位，
// 按钮进入 pending（禁用 + 显示「…」），避免后端响应前的重复点击竞态与「点了没
// 反应」的观感；请求完成/失败后复位。
const cameraPending = ref<Record<string, boolean>>({})
// Model-level Run all / Stop all guard. Without this, a second click can race
// the first multi-camera operation while the WAN request is still pending.
const modelPending = ref<Record<string, boolean>>({})

function toggleControlExpand(id: string): void {
  controlExpanded.value[id] = !controlExpanded.value[id]
  if (controlExpanded.value[id]) void loadScriptCameraRuns(id)
}

function isRunning(id: string): boolean {
  return scriptHasRunningCamera(id)
}

// Per-camera Run/Stop. Each camera is an independent worker, so the response only
// reflects that camera; a refusal (offline camera, missing weights) surfaces the
// backend reason and the row keeps the last known state.
//
// Every click is logged with the AI model id/name + camera + elapsed time so the
// console line and the backend request log (same requestId) can be matched when
// tracking which model/camera was started and when.
async function onToggleCameraRun(scriptId: string, camera: string): Promise<void> {
  const key = `${scriptId}::${camera}`
  // 防重复点击：同一相机已有 Run/Stop 请求在飞时忽略后续点击。
  if (cameraPending.value[key]) return
  const scriptName = store.scripts.find((s) => s.id === scriptId)?.name ?? scriptId
  const startedAt = performance.now()
  cameraPending.value[key] = true
  console.log(`[ui] Run/Stop clicked: model="${scriptName}" (${scriptId}) camera="${camera}"`)
  try {
    await toggleCameraRun(scriptId, camera)
    console.log(
      `[ui] Run/Stop finished: model="${scriptName}" (${scriptId}) camera="${camera}" ` +
        `elapsed=${(performance.now() - startedAt).toFixed(0)}ms`,
    )
  } catch (err) {
    console.error(
      `[ui] Run/Stop failed: model="${scriptName}" (${scriptId}) camera="${camera}" ` +
        `elapsed=${(performance.now() - startedAt).toFixed(0)}ms error=${err instanceof Error ? err.message : String(err)}`,
    )
    alert(err instanceof Error ? err.message : String(err))
    await loadScriptCameraRuns(scriptId)
  } finally {
    cameraPending.value[key] = false
  }
}

/** Whether one camera can be started (online and not already running). */
function cameraCanRun(scriptId: string, camera: string): boolean {
  return cameraRun(scriptId, camera).can_run
}

/** Tooltip for a camera's Status pill, including any backend failure reason. */
function cameraStatusTitle(scriptId: string, camera: string): string {
  const run = cameraRun(scriptId, camera)
  const parts = [`Camera link: ${run.camera_status}`, `AI model: ${run.status}`]
  if (!run.enabled) parts.push('Disabled for this camera on the Camera page')
  if (run.message) parts.push(run.message)
  return parts.join(' · ')
}

/** Status pill label: Disabled wins, then Running, then camera connectivity. */
function runPillLabel(scriptId: string, camera: string): string {
  const run = cameraRun(scriptId, camera)
  if (!run.enabled) return 'Disabled'
  if (run.status === 'running') return 'Running'
  return run.camera_status === 'online' ? 'Online' : 'Offline'
}

/** Why the Run/Stop button is enabled or not, in the operator's terms. */
function cameraRunTitle(scriptId: string, camera: string): string {
  const run = cameraRun(scriptId, camera)
  if (run.status === 'running') return 'Stop this camera'
  if (!run.enabled) return 'Disabled on the Camera page — enable it there to run'
  if (!run.can_run) return 'Camera is offline'
  return 'Run this camera'
}

// Poll the run state of every expanded AI model so a worker that exits on its own
// (unreachable camera, model that failed to load) is reflected without a reload.
// 仅在「有展开行」时才轮询：无展开行时完全停止 timer，不产生任何后台请求。
let pollTimer: number | null = null

async function refreshExpandedCameraRuns(): Promise<void> {
  // 仅在 Configuration → AI model 页可见时轮询：切到其他 tab（v-show 常驻挂载）后台不发请求。
  if (store.activeTab !== 'config' || store.configTab !== 'model') return
  const ids = Object.entries(controlExpanded.value)
    .filter(([, expanded]) => expanded)
    .map(([id]) => id)
  if (!ids.length) return
  await Promise.all(ids.map((id) => loadScriptCameraRuns(id)))
}

function syncPollTimer(): void {
  const hasExpanded = Object.values(controlExpanded.value).some(Boolean)
  if (hasExpanded && pollTimer === null) {
    pollTimer = window.setInterval(refreshExpandedCameraRuns, 5000)
  } else if (!hasExpanded && pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
}

// 展开/收起任意 AI model 行时，按需启动或停止轮询 timer。
watch(controlExpanded, syncPollTimer)

/** Assign a camera to this AI model (persisted; the Camera page sees it too). */
async function onAddStreamCamera(scriptId: string): Promise<void> {
  const cam = streamAddSelection.value[scriptId]
  if (!cam) return
  try {
    await addStreamCamera(scriptId, cam)
    streamAddSelection.value[scriptId] = ''
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

/** Unassign a camera from this AI model (stops its worker, drops its ROI). */
async function onRemoveStreamCamera(scriptId: string, cam: string): Promise<void> {
  if (!window.confirm(`Remove "${cam}" from this AI model? Its worker is stopped and its ROI is cleared.`))
    return
  try {
    await removeStreamCamera(scriptId, cam)
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

async function onToggleRun(id: string): Promise<void> {
  if (modelPending.value[id]) return
  modelPending.value[id] = true
  try {
    await toggleRun(id)
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  } finally {
    modelPending.value[id] = false
  }
}

// Script filters; Organization / Camera 都会作为查询参数传给后端。
const scriptFilterStatus = ref('')
const scriptFilterScenario = ref('')
const scriptFilterOrgId = ref(store.activeOrgId)
const scriptFilterCamera = ref('')
const scriptOrganizations = ref<OrganizationRecord[]>([])
const scriptOrganizationsLoading = ref(false)
const scriptFilterLoading = ref(false)
// null = 未筛选，展示完整列表；否则展示后端筛选结果
const filteredScripts = ref<Script[] | null>(null)
// Camera 下拉候选：Filter 所选组织下的摄像机（camera ↔ AI model 关系过滤）。
const scriptFilterCameras = ref<Camera[]>([])
const scriptFilterCamerasLoading = ref(false)

const scriptScenarioOptions = computed(() => {
  const scenarios = new Set<string>()
  for (const s of store.scripts) {
    const sc = (s.scenario ?? '').trim()
    if (sc) scenarios.add(sc)
  }
  return [...scenarios].sort()
})

// 列表展示数据：筛选态用后端结果，否则用完整列表
const displayedScripts = computed(() => filteredScripts.value ?? store.scripts)

async function loadScriptOrganizations(): Promise<void> {
  scriptOrganizationsLoading.value = true
  try {
    // 后端 GET /api/orgs 默认已按 visible 过滤（隐藏组织不返回），
    // 下拉严格遵循后端可见集合，与 Organization 管理页的开关保持一致。
    scriptOrganizations.value = (await listOrganizations()).filter((org) => org.status === 'active')
  } catch {
    scriptOrganizations.value = [{
      org_id: store.activeOrgId,
      org_name: store.activeOrgName || '',
      source: 'local',
      status: 'active',
    }]
  } finally {
    scriptOrganizationsLoading.value = false
  }
}

/** 拉取 Filter 目标组织下的摄像机，作为 Camera（关系）过滤的候选。 */
async function loadScriptFilterCameras(orgId: string): Promise<void> {
  scriptFilterCamerasLoading.value = true
  try {
    // 目标组织 = 当前活动组织时直接用已加载的 store.cameras，避免重复请求；
    // 跨组织时显式传 org_id（后端 list_cameras 支持显式组织覆盖）。
    if (orgId === store.activeOrgId) {
      scriptFilterCameras.value = [...store.cameras]
    } else {
      scriptFilterCameras.value = await apiListCameras(undefined, orgId)
    }
  } catch {
    scriptFilterCameras.value = []
  } finally {
    scriptFilterCamerasLoading.value = false
  }
}

// 切换 Filter 的 Organization 时重新加载候选摄像机，并清掉失效的 Camera 选择。
watch(scriptFilterOrgId, (orgId) => {
  scriptFilterCamera.value = ''
  void loadScriptFilterCameras(orgId)
})

async function applyScriptFilter(): Promise<void> {
  scriptFilterLoading.value = true
  try {
    // 先切活动组织（请求头 X-Organization-Id），再带上一致的 org_id 查询参数，
    // 避免中间件因「头与查询组织不一致」返回 400。
    if (scriptFilterOrgId.value !== store.activeOrgId) await setActiveOrgId(scriptFilterOrgId.value)
    const { scripts } = await apiListScripts(
      scriptFilterStatus.value || undefined,
      scriptFilterOrgId.value || undefined,
      scriptFilterScenario.value || undefined,
      false,
      scriptFilterCamera.value || undefined,
    )
    filteredScripts.value = scripts
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  } finally {
    scriptFilterLoading.value = false
  }
}

function resetScriptFilter(): void {
  scriptFilterStatus.value = ''
  scriptFilterScenario.value = ''
  scriptFilterOrgId.value = store.activeOrgId
  scriptFilterCamera.value = ''
  filteredScripts.value = null
}

watch(
  () => store.activeOrgId,
  (orgId) => {
    scriptFilterOrgId.value = orgId
    scriptFilterCamera.value = ''
    filteredScripts.value = null
  },
)

function openScriptDetail(id: string): void {
  if (!modelAdmin.value) return
  store.scriptDetailMode = 'edit'
  store.currentScriptDetailId = id
  store.showScriptDetail = true
}

async function removeScript(s: Script): Promise<void> {
  if (!canDeleteModels.value) return
  if (
    !window.confirm(
      `Delete the AI model "${s.name}"? It stops on every camera and its per-camera instances are removed. You can restore it afterwards from the "Deleted" list.`,
    )
  )
    return
  try {
    await removeScriptRecord(s.id)
    resetScriptFilter()
    // The model no longer exists, so drop any view state pointing at it.
    if (store.controlSelectedId === s.id) store.controlSelectedId = null
    if (store.currentScriptDetailId === s.id) store.currentScriptDetailId = null
    delete controlExpanded.value[s.id]
    delete streamAddSelection.value[s.id]
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

// ---------------------------------------------------------------------------
// Deleted AI models (soft delete + restore)
// ---------------------------------------------------------------------------

const showDeleted = ref(false)
const modelAdmin = ref(false)
// 任何登入 user 都可軟刪除/還原 AI model（後端 configure 級別）。
const canDeleteModels = ref(false)
const deletedLoading = ref(false)

watch(
  () => [auth.authenticated, auth.user?.sub, store.activeOrgId, store.projectId] as const,
  async ([authenticated, subject, org], _, onCleanup) => {
    let active = true
    onCleanup(() => { active = false })
    modelAdmin.value = false
    canDeleteModels.value = false
    store.showScriptDetail = false
    showDeleted.value = false
    store.deletedScripts = []
    if (!authenticated || !subject || !org) return
    canDeleteModels.value = true
    await loadDeletedScripts()
    const allowed = await canManageModels().catch(() => false)
    if (!active || !allowed) return
    modelAdmin.value = true
  },
  { immediate: true },
)

async function toggleDeleted(): Promise<void> {
  if (!canDeleteModels.value) return
  showDeleted.value = !showDeleted.value
  if (!showDeleted.value) return
  deletedLoading.value = true
  try {
    await loadDeletedScripts()
  } finally {
    deletedLoading.value = false
  }
}

async function restoreScript(s: Script): Promise<void> {
  if (!canDeleteModels.value) return
  try {
    await restoreScriptRecord(s.id)
    resetScriptFilter()
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

function addScript(): void {
  if (!modelAdmin.value) return
  store.scriptDetailMode = 'add'
  store.currentScriptDetailId = null
  store.newScriptName = ''
  store.newScriptDescription = ''
  // Base scenario defaults to the first built-in AI model (see ScriptDetailModal).
  store.newScriptBaseId = ''
  store.showScriptDetail = true
}

onMounted(async () => {
  await Promise.all([loadScripts(), loadScriptOrganizations(), loadScriptFilterCameras(store.activeOrgId)])
  // Per-camera run state drives the Run/Stop buttons and their Online/Offline link.
  await loadAllCameraRuns()
  // 只有存在展开行时才启动轮询；无展开行不产生任何后台请求。
  syncPollTimer()
})

onBeforeUnmount(() => {
  if (pollTimer) window.clearInterval(pollTimer)
})

// 切到 Configuration → AI model 时重新加载组织下拉，
// 同步 Organization 管理页最新的 visible 开关。
watch(
  () => [store.activeTab, store.configTab] as const,
  ([tab, configTab]) => {
    if (tab === 'config' && configTab === 'model') void loadScriptOrganizations()
  },
)
</script>

<template>
  <section>
    <div class="page-head">
      <div>
        <h1>AI model</h1>
        <p class="subtitle">Start and stop AI models, and review which cameras run each AI model.</p>
      </div>
    </div>

    <!-- Single list only: run control and AI model settings are merged. Expanding a row
         edits that AI model's Camera output streams. Previously this page rendered the
         same catalog twice (a run-control list plus an "AI model setting" table). -->
    <section class="panel config-content">
      <div class="config-head">
        <div>
          <h2>AI model setting</h2>
          <p class="subtitle">Review AI model status, descriptions, parameters and assigned cameras.</p>
        </div>
        <div v-if="canDeleteModels || modelAdmin" class="row-actions">
          <button v-if="canDeleteModels" class="btn" @click="toggleDeleted">
            Deleted ({{ store.deletedScripts.length }})
          </button>
          <button v-if="modelAdmin" class="btn primary" @click="addScript">+ Add AI model</button>
        </div>
      </div>
      <div class="filter-bar">
        <div class="field">
          <label>Run status</label>
          <select v-model="scriptFilterStatus">
            <option value="">All statuses</option>
            <option value="running">Running</option>
            <option value="stopped">Stopped</option>
          </select>
        </div>
        <div class="field">
          <label>Organization</label>
          <select v-model="scriptFilterOrgId" :disabled="scriptOrganizationsLoading || scriptFilterLoading">
            <option v-for="org in scriptOrganizations" :key="org.org_id" :value="org.org_id">
              {{ org.org_name || org.org_id }}
            </option>
          </select>
        </div>
        <div class="field">
          <label>Scenario</label>
          <select v-model="scriptFilterScenario">
            <option value="">All scenarios</option>
            <option v-for="sc in scriptScenarioOptions" :key="sc" :value="sc">{{ sc }}</option>
          </select>
        </div>
        <div class="field">
          <label>Camera</label>
          <select
            v-model="scriptFilterCamera"
            :disabled="scriptFilterCamerasLoading || scriptFilterLoading"
            title="Only AI models assigned to this camera (camera ↔ AI model relation)"
          >
            <option value="">All cameras</option>
            <option v-for="cam in scriptFilterCameras" :key="cam.id" :value="cam.name">{{ cam.name }}</option>
          </select>
        </div>
        <div class="filter-actions">
          <button class="btn primary" :disabled="scriptFilterLoading" @click="applyScriptFilter">
            {{ scriptFilterLoading ? 'Filtering…' : 'Filter' }}
          </button>
          <button class="btn" @click="resetScriptFilter">Reset</button>
        </div>
      </div>

      <!-- Soft-deleted AI models: restoring re-adds the very same catalog entry,
           because deletion only flags the model and clears its runtime state. -->
      <div v-if="canDeleteModels && showDeleted" class="deleted-panel">
        <div class="deleted-head">
          <h3>Deleted AI models</h3>
          <span class="subtitle">
            {{ deletedLoading ? 'Loading…' : 'Restore brings the model back with its detector wiring intact.' }}
          </span>
        </div>
        <p v-if="!deletedLoading && !store.deletedScripts.length" class="subtitle deleted-empty">
          No deleted AI model.
        </p>
        <div v-for="d in store.deletedScripts" :key="d.id" class="deleted-row">
          <div>
            <strong>{{ d.name }}</strong>
            <span class="subtitle">{{ d.id }} · {{ d.organization || '—' }} · {{ d.scenario || '—' }}</span>
          </div>
          <button class="btn primary" @click="restoreScript(d)">Restore</button>
        </div>
      </div>

      <div class="config-list">
        <div v-for="s in displayedScripts" :key="s.id">
          <div class="config-row">
            <div>
              <div class="ai-model-title">
                <button class="camera-expand-btn" @click="toggleControlExpand(s.id)">
                  {{ controlExpanded[s.id] ? '−' : '+' }}
                </button>
                <button class="camera-link" @click="store.controlSelectedId = s.id; store.showControlDetail = true">
                  {{ s.name }}
                </button>
                <span class="pill" :class="{ gray: !isRunning(s.id) }">
                  {{ isRunning(s.id) ? 'Running' : 'Stopped' }}
                </span>
              </div>
              <span>{{ s.meta }} · {{ s.cameras.length }} cameras</span>
              <span v-if="s.description" class="script-desc">{{ s.description }}</span>
              <span v-if="s.organization || s.scenario" class="subtitle">
                {{ s.organization || '—' }} · {{ s.scenario || '—' }}
              </span>
              <div v-if="s.availableOrgs?.length" class="model-orgs">
                <strong>Available organizations:</strong>
                <span v-for="org in s.availableOrgs" :key="org.org_id" :title="org.org_id">
                  {{ org.org_name || org.org_id }}
                </span>
              </div>
            </div>
            <div class="row-actions">
              <span v-if="!s.cameras.length" class="pill gray" title="Assign a camera before running">
                No camera
              </span>
              <button
                v-else
                class="btn"
                :class="isRunning(s.id) ? 'dark' : 'primary'"
                :disabled="modelPending[s.id]"
                :title="isRunning(s.id) ? 'Stop every camera of this AI model' : 'Run on every online camera'"
                @click="onToggleRun(s.id)"
              >
                {{ modelPending[s.id] ? (isRunning(s.id) ? 'Stopping…' : 'Starting…') : (isRunning(s.id) ? 'Stop all' : 'Run all') }}
              </button>
              <button v-if="modelAdmin" class="btn" @click="openScriptDetail(s.id)">Detail</button>
              <button v-if="canDeleteModels" class="btn" @click="removeScript(s)">Delete</button>
            </div>
          </div>
          <div v-if="controlExpanded[s.id]" class="camera-script-sub">
            <div class="stream-map">
              <div class="stream-map-row head">
                <div>Camera</div>
                <div>Input stream (raw)</div>
                <div>Output stream (AI cam)</div>
                <div></div>
                <div>Status</div>
                <div>Run</div>
                <div></div>
              </div>
              <div v-for="cam in s.cameras" :key="cam" class="stream-map-row">
                <div class="stream-cam" :title="cam">{{ cam }}</div>
                <div class="stream-in" :title="redactUrl(store.cameraInputs[cam] ?? '')">{{ redactUrl(store.cameraInputs[cam] ?? '—') }}</div>
                <!-- Read-only: the annotated stream is derived from the AI model + camera -->
                <div class="stream-out" :title="redactUrl(scriptOutput(s.id, cam))">
                  <span class="stream-out-value">{{ redactUrl(scriptOutput(s.id, cam)) }}</span>
                </div>
                <!-- flexible spacer: keeps Status/Run anchored to the right -->
                <div></div>
                <div class="stream-status">
                  <!-- Run state is linked to connectivity: offline cameras cannot run. -->
                  <span
                    class="pill"
                    :class="cameraRun(s.id, cam).enabled && cameraRun(s.id, cam).status === 'running' ? '' : 'gray'"
                    :title="cameraStatusTitle(s.id, cam)"
                  >
                    {{ runPillLabel(s.id, cam) }}
                  </span>
                </div>
                <div class="stream-run">
                  <button
                    class="btn btn-xs"
                    :class="cameraRun(s.id, cam).status === 'running' ? 'dark' : 'primary'"
                    :disabled="cameraPending[`${s.id}::${cam}`] || (cameraRun(s.id, cam).status !== 'running' && !cameraCanRun(s.id, cam))"
                    :title="cameraRunTitle(s.id, cam)"
                    @click="onToggleCameraRun(s.id, cam)"
                  >
                    {{ cameraPending[`${s.id}::${cam}`] ? '…' : (cameraRun(s.id, cam).status === 'running' ? 'Stop' : 'Run') }}
                  </button>
                </div>
                <button class="icon-btn stream-del" title="Remove camera" @click="onRemoveStreamCamera(s.id, cam)">×</button>
              </div>
              <div v-if="!s.cameras.length" class="camera-script-empty">No cameras assigned to this AI model.</div>
              <div v-if="availableStreamCameras(s.id).length" class="stream-map-add">
                <select v-model="streamAddSelection[s.id]">
                  <option value="">Select a camera…</option>
                  <option v-for="c in availableStreamCameras(s.id)" :key="c" :value="c">{{ c }}</option>
                </select>
                <button class="btn" :disabled="!streamAddSelection[s.id]" @click="onAddStreamCamera(s.id)">+ Add camera</button>
              </div>
              <div v-else class="subtitle" style="margin-top: 8px">All cameras are assigned to this AI model.</div>
            </div>
          </div>
        </div>
        <div v-if="!displayedScripts.length" class="detail-empty">
          {{ filteredScripts ? 'No AI models match the current filters.' : 'No AI models available.' }}
        </div>
      </div>
    </section>

    <ControlModal v-if="controlSelected" />
    <ScriptDetailModal v-if="modelAdmin" @organizations-changed="resetScriptFilter" />
  </section>
</template>

<style scoped>
.model-orgs {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.model-orgs span:not(:last-child)::after { content: ','; }
</style>
