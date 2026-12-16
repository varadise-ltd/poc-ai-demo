<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { listCameras, listOrganizations, redactUrl, type OrganizationRecord } from '../api'
import {
  addCameraAIRecord,
  cameraRun,
  checkCameraStatus,
  loadAllCameraRuns,
  loadCameraAI,
  loadCameras,
  loadScripts,
  removeCameraAIRecord,
  removeCameraRecord,
  store,
  setActiveOrgId,
  updateCameraAIRecord,
} from '../store'
import type { Camera, CameraAI } from '../types'
import CameraEditorModal from './modals/CameraEditorModal.vue'
import AiDetailModal from './modals/AiDetailModal.vue'
import AddAiModal from './modals/AddAiModal.vue'

// Camera status filter; tenant scope is controlled by the active Org ID.
const cameraFilterStatus = ref('')
const cameraFilterOrgId = ref(store.activeOrgId)
const cameraOrganizations = ref<OrganizationRecord[]>([])
const cameraOrganizationsLoading = ref(false)
const cameraFilterLoading = ref(false)
// null = 未筛选，展示完整列表；否则展示后端筛选结果
const filteredCameras = ref<Camera[] | null>(null)

// 列表展示数据：筛选态用后端结果，否则用完整列表
const displayedCameras = computed(() => filteredCameras.value ?? store.cameras)
const checks = ref<Record<string, { pending: boolean; failed: boolean; message: string }>>({})

async function checkInput(cam: Camera) {
  const results = checks.value
  if (results[cam.id]?.pending) return
  results[cam.id] = { pending: true, failed: false, message: '' }
  try {
    const result = await checkCameraStatus(cam.name, cam.id)
    if (results !== checks.value) return
    const row = filteredCameras.value?.find(item => item.id === cam.id)
    if (row) row.status = result.status
    const { probe } = result
    let message = 'Stream opened but no frame was received.'
    if (probe.stream_ok) message = `Video received: ${probe.width} x ${probe.height}`
    else if (!probe.valid) message = 'Invalid stream URL. Check the format.'
    else if (!probe.reachable) message = 'Cannot reach the stream host or port.'
    else if (!probe.message.startsWith('No frame')) message = 'Host reachable. Cannot open stream. Check the path, source and access.'
    results[cam.id] = { pending: false, failed: !probe.stream_ok, message }
  } catch {
    results[cam.id] = { pending: false, failed: true, message: 'Check failed. Camera status not confirmed.' }
  }
  results[cam.id].message = `${new Date().toLocaleTimeString()} · ${results[cam.id].message}`
}

async function loadCameraOrganizations(): Promise<void> {
  cameraOrganizationsLoading.value = true
  try {
    // 后端 GET /api/orgs 默认已按 visible 过滤（隐藏组织不返回），
    // 下拉严格遵循后端可见集合，与 Organization 管理页的开关保持一致。
    cameraOrganizations.value = (await listOrganizations()).filter((org) => org.status === 'active')
  } catch {
    cameraOrganizations.value = [{
      org_id: store.activeOrgId,
      org_name: store.activeOrgName || '',
      source: 'local',
      status: 'active',
    }]
  } finally {
    cameraOrganizationsLoading.value = false
  }
}

async function applyCameraFilter(): Promise<void> {
  cameraFilterLoading.value = true
  try {
    // Camera APIs are tenant-scoped by X-Organization-Id. Changing this
    // selector therefore changes the active tenant before reloading rows.
    if (cameraFilterOrgId.value !== store.activeOrgId) {
      await setActiveOrgId(cameraFilterOrgId.value)
    }
    // 把 status 作为查询参数交给后端，由后端按条件过滤并记录日志
    // （前端不再本地过滤，保证列表与后端日志/数据一致）。
    filteredCameras.value = await listCameras(
      cameraFilterStatus.value || undefined,
      cameraFilterOrgId.value || undefined,
    )
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  } finally {
    cameraFilterLoading.value = false
  }
}

function resetCameraFilter(): void {
  cameraFilterStatus.value = ''
  cameraFilterOrgId.value = store.activeOrgId
  filteredCameras.value = null
}

watch(
  [() => store.activeOrgId, () => store.projectId],
  ([orgId]) => {
    cameraFilterOrgId.value = orgId
    filteredCameras.value = null
    checks.value = {}
  },
)

// 相机展开：显示该相机下配置的 AI model 实例（参考 index 框架的展开结构）
const cameraExpanded = ref<Record<string, boolean>>({})

function toggleCameraExpand(name: string): void {
  cameraExpanded.value[name] = !cameraExpanded.value[name]
}

// 每个相机下的 AI model 实例：来自后端 camera_ai（index 的 cameraAI 结构）
function cameraInstances(camName: string): CameraAI[] {
  return store.cameraAI.filter((a) => a.camera === camName)
}

/**
 * Per-camera run state of one instance.
 *
 * Read from the shared `(scriptId, camera)` run state — the same source the AI
 * model page uses — instead of the script-level aggregate, so one camera's row no
 * longer reports "Running" just because another camera of that model is running.
 */
function instanceRun(inst: CameraAI) {
  return cameraRun(inst.scriptId, inst.camera)
}

function instanceStatusLabel(inst: CameraAI): string {
  const run = instanceRun(inst)
  if (!run.enabled) return 'Disabled'
  if (run.status === 'running') return 'Running'
  return run.camera_status === 'online' ? 'Stopped' : 'Offline'
}

async function onToggleInstance(inst: CameraAI): Promise<void> {
  try {
    await updateCameraAIRecord(inst.iid, { enabled: !inst.enabled })
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

// ⋯ 菜单（单实例，点击外部关闭）
const aiMenu = ref<{ iid: number; camera: string } | null>(null)

function toggleAiMenu(e: MouseEvent, inst: CameraAI): void {
  e.stopPropagation()
  aiMenu.value = aiMenu.value?.iid === inst.iid ? null : { iid: inst.iid, camera: inst.camera }
}

function closeAiMenu(): void {
  aiMenu.value = null
}

async function onDeleteInstance(inst: CameraAI): Promise<void> {
  closeAiMenu()
  if (!window.confirm(`Delete the AI model "${inst.name}" from ${inst.camera}? This removes its custom configuration and cannot be undone.`)) return
  try {
    await removeCameraAIRecord(inst.iid)
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

function openCameraEditor(cam: Camera): void {
  store.cameraEditorMode = 'edit'
  store.cameraEditorId = cam.id
  store.cameraEditorTitle = cam.name
  store.cameraEditorName = cam.name
  store.cameraEditorRtmp = cam.rtmp
  store.cameraEditorResolution = cam.resolution ?? '1920 × 1080'
  store.cameraEditorRotate = cam.rotate ?? '0°'
  store.cameraEditorOrgId = cam.orgId ?? cam.organization ?? store.activeOrgId
  store.cameraEditorOrgName = cam.orgName ?? store.activeOrgName ?? ''
  store.cameraEditorProjectId = cam.projectId ?? ''
  store.cameraEditorOrgAdmin = cam.org_admin ?? ''
  store.cameraEditorChanged = false
  store.showCameraEditor = true
}

function addCamera(): void {
  store.cameraEditorMode = 'add'
  store.cameraEditorId = null
  store.cameraEditorTitle = ''
  store.cameraEditorName = ''
  store.cameraEditorRtmp = ''
  store.cameraEditorResolution = '1920 × 1080'
  store.cameraEditorRotate = '0°'
  store.cameraEditorOrgId = store.activeOrgId
  store.cameraEditorOrgName = store.activeOrgName || ''
  store.cameraEditorProjectId = store.projectId || ''
  store.cameraEditorOrgAdmin = ''
  store.cameraEditorChanged = false
  store.showCameraEditor = true
}

async function removeCamera(cam: Camera): Promise<void> {
  if (!window.confirm(`Soft-delete "${cam.name}"? Its AI-model and ROI configuration will be retained for later restore.`)) return
  try {
    await removeCameraRecord(cam.id)
    resetCameraFilter()
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

// AI model 实例详情（Common / ROI setting）
function openAiDetail(inst: CameraAI): void {
  closeAiMenu()
  store.aiDetailCamera = inst.camera
  store.aiDetailScriptId = inst.scriptId
  store.aiDetailIid = inst.iid
  store.showAiDetail = true
}

// Add AI modal
const addAiCamera = ref('')

function openAddAi(camName: string): void {
  addAiCamera.value = camName
  store.showAddAi = true
}

async function onConfirmAddAi(payload: { scriptId: string; name: string; enabled: boolean; output: string; params: Record<string, number | boolean> }): Promise<void> {
  try {
    await addCameraAIRecord({
      camera: addAiCamera.value,
      scriptId: payload.scriptId,
      name: payload.name,
      enabled: payload.enabled,
      output: payload.output,
      params: payload.params,
    })
    cameraExpanded.value[addAiCamera.value] = true
    store.showAddAi = false
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

// 摄像机状态定时刷新：后端会按 CAMERA_HEALTH_CHECK_INTERVAL（默认 5 分钟）探测
// 每台摄像机的可达性并写回 online/offline，前端同步拉取，让「Connected / Offline」
// 徽章无需手动刷新即可及时更新（失联时变灰显示 Offline）。
const CAMERA_REFRESH_INTERVAL_MS = 5 * 60 * 1000
let cameraRefreshTimer: number | null = null

onMounted(async () => {
  // The AI model catalog and the camera instances are two views of one relation,
  // so both (and the per-camera run states) are loaded together.
  await Promise.all([loadCameras(), loadScripts(), loadCameraAI(), loadCameraOrganizations()])
  await loadAllCameraRuns()

  // 定时静默刷新：仅在停留在 Configuration → Camera 页时拉取，避免后台无谓请求。
  cameraRefreshTimer = window.setInterval(() => {
    if (store.activeTab === 'config' && store.configTab === 'camera') loadCameras(true)
  }, CAMERA_REFRESH_INTERVAL_MS)
})

onBeforeUnmount(() => {
  if (cameraRefreshTimer !== null) window.clearInterval(cameraRefreshTimer)
})

// 切到 Configuration → Camera 时重新加载组织下拉，
// 同步 Organization 管理页最新的 visible 开关。
watch(
  () => [store.activeTab, store.configTab] as const,
  ([tab, configTab]) => {
    if (tab === 'config' && configTab === 'camera') void loadCameraOrganizations()
  },
)
</script>

<template>
  <section @click="closeAiMenu">
    <div class="page-head">
      <div>
        <h1>Camera setting</h1>
        <p class="subtitle">Register raw cameras by pasting the stream address (RTSP / RTMP, with or without username &amp; password) assigned by CCTV Hub.</p>
      </div>
    </div>

    <section class="panel config-content">
      <div class="config-head">
        <p class="subtitle">Add, edit and manage multiple camera sources.</p>
        <button class="btn primary" @click="addCamera">+ Add camera</button>
      </div>
      <div class="camera-filter-bar">
        <div class="field">
          <label>Status</label>
          <select v-model="cameraFilterStatus">
            <option value="">All statuses</option>
            <option value="online">Online</option>
            <option value="offline">Offline</option>
          </select>
        </div>
        <div class="field">
          <label>Organization</label>
          <select v-model="cameraFilterOrgId" :disabled="cameraOrganizationsLoading || cameraFilterLoading">
            <option v-for="org in cameraOrganizations" :key="org.org_id" :value="org.org_id">
              {{ org.org_name || org.org_id }}
            </option>
          </select>
        </div>
        <div class="filter-actions">
          <button class="btn primary" :disabled="cameraFilterLoading" @click="applyCameraFilter">
            {{ cameraFilterLoading ? 'Filtering…' : 'Filter' }}
          </button>
          <button class="btn" @click="resetCameraFilter">Reset</button>
        </div>
      </div>
      <div v-if="store.cameraLoading" class="detail-empty">Loading cameras…</div>
      <div v-else-if="store.cameraError" class="detail-empty" style="color: var(--red)">{{ store.cameraError }}</div>
      <div v-else class="config-list">
        <div v-for="cam in displayedCameras" :key="cam.id">
          <div class="config-row">
            <div>
              <div style="display: flex; align-items: center; gap: 10px">
                <button class="camera-expand-btn" @click="toggleCameraExpand(cam.name)">
                  {{ cameraExpanded[cam.name] ? '−' : '+' }}
                </button>
                <button class="camera-link" @click="openCameraEditor(cam)">{{ cam.name }}</button>
                <span class="pill" :class="{ gray: cam.status !== 'online' }">
                  {{ cam.status === 'online' ? 'Connected' : 'Offline' }}
                </span>
              </div>
              <span :title="redactUrl(cam.rtmp)">{{ redactUrl(cam.rtmp) }}</span>
              <span v-if="cam.organization || cam.org_admin" class="subtitle">
                {{ cam.organization || '—' }} · {{ cam.org_admin || '—' }}
              </span>
              <div v-if="checks[cam.id]?.message" role="status" class="subtitle" style="overflow-wrap: anywhere"
                :style="{ color: checks[cam.id].failed ? 'var(--red)' : 'var(--green)' }">
                {{ checks[cam.id].message }}<br />Camera ID: {{ cam.id }}
              </div>
            </div>
            <div class="row-actions">
              <button class="btn" :disabled="checks[cam.id]?.pending" title="Check the saved input stream and update camera status" @click="checkInput(cam)">
                {{ checks[cam.id]?.pending ? 'Checking…' : 'Check' }}
              </button>
              <button class="btn" @click="openCameraEditor(cam)">Edit</button>
              <button class="btn" @click="removeCamera(cam)">Delete</button>
            </div>
          </div>
          <div v-if="cameraExpanded[cam.name]" class="camera-script-sub">
            <template v-if="cameraInstances(cam.name).length">
              <div v-for="inst in cameraInstances(cam.name)" :key="inst.iid" class="camera-script-row">
                <span class="switch" :class="{ off: !inst.enabled }" @click="onToggleInstance(inst)"></span>
                <div style="flex: 1">
                  <button class="camera-link" @click="openAiDetail(inst)">{{ inst.name }}</button>
                  <div class="script-meta">Based on {{ store.scripts.find((s) => s.id === inst.scriptId)?.name || inst.scriptId }}</div>
                </div>
                <span class="pill" :class="{ gray: instanceStatusLabel(inst) !== 'Running' }">
                  {{ instanceStatusLabel(inst) }}
                </span>
                <div class="ai-menu-wrap">
                  <button class="icon-btn ai-menu-btn" title="More" @click="toggleAiMenu($event, inst)">⋯</button>
                  <div v-if="aiMenu?.iid === inst.iid" class="ai-menu" @click.stop>
                    <button class="ai-menu-item danger" @click="onDeleteInstance(inst)">Delete</button>
                  </div>
                </div>
              </div>
            </template>
            <div v-else class="camera-script-empty">No AI models configured for this camera.</div>
            <div class="camera-ai-add">
              <button class="btn" @click="openAddAi(cam.name)">+ Add AI</button>
            </div>
          </div>
        </div>
        <div v-if="!displayedCameras.length" class="detail-empty">
          {{ filteredCameras ? 'No cameras match the current filters.' : 'No cameras available.' }}
        </div>
      </div>
    </section>

    <CameraEditorModal />
    <AiDetailModal />
    <AddAiModal v-if="store.showAddAi" :camera="addAiCamera" @confirm="onConfirmAddAi" />
  </section>
</template>
