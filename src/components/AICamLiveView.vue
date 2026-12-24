<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { countHistoryEvents, fetchTenantAsset, getCraneLive, getGateLive, getPickupBayLive, getPortMonitoring, getRoi, isNormalizedRoiPoints, listHistoryEvents, listOrganizations, portEventLabels, probeStream, runScriptCamera, snapshotUrl, streamUrl } from '../api'
import type { CraneLiveInfo, GateLiveInfo, PickupBayLiveInfo, PortReport, RoiPolygon } from '../api'
import type { Camera, EventItem, Script } from '../types'
import { formatDisplayConfidence } from '../confidence'
import {
  addStreamCamera,
  alertToEvent,
  loadCameraAI,
  loadCameras,
  loadScripts,
  refreshSelectedScriptRun,
  selectedScript,
  selectedScriptRun,
  store,
  updateCameraAIRecord,
} from '../store'
import ResultDetailModal from './modals/ResultDetailModal.vue'
import HistoryModal from './modals/HistoryModal.vue'

const PREVIEW_LOG_TAG = '[preview-v3]'
function previewLog(message: string, detail?: unknown): void {
  console.info(`${PREVIEW_LOG_TAG} ${message}`, detail ?? '')
}

const isRunning = computed(() =>
  !!selectedInstance.value?.enabled && selectedScriptRun.value.status === 'running',
)

// 预览显示开关（纯前端）：Preview / Stop Preview 只控制是否显示预览画面，
// 与后端 AI model 是否 running 无关。后端 worker 只在 AI model 页手动 Stop
// 才停止，否则一直保持 running。
const previewing = ref(false)
let previewStart: Date | null = null
const streamEpoch = ref(0)
const streamHasFrame = ref(false)
const streamConnectionError = ref(false)

// ---------------------------------------------------------------------------
// The active Org ID is supplied by the API client as X-Organization-Id.
// ---------------------------------------------------------------------------
const selectionLoading = ref(true)
const selectionBusy = computed(() => selectionLoading.value)
const selectionError = computed(() =>
  store.cameraError || store.scriptError || store.cameraAIError,
)
// 当前组织的展示名：与 Camera setting / AI model setting 用同一数据源
// （listOrganizations() → GET /api/orgs 引導端點，從本地 organizations 表拿
// org_name，如 React Ltd），保证 AI Cam Live 的 Organization 展示与其它页面完全一致，
// 不依赖 TopBar 异步链的时序。
const liveOrgName = ref('')

async function loadLiveOrgName(): Promise<void> {
  try {
    const orgs = await listOrganizations()
    const match = orgs.find((org) => org.org_id === store.activeOrgId)
    liveOrgName.value = match?.org_name || store.activeOrgName || ''
  } catch {
    liveOrgName.value = store.activeOrgName || ''
  }
}

watch(() => store.activeOrgId, () => void loadLiveOrgName())
// null = 未筛选（展示完整摄像机列表）；否则为后端按组织筛选的结果
const filteredCameras = ref<Camera[] | null>(null)
// 同一组织筛选也作用于检测脚本下拉（后端 GET /api/scripts?organization=）
const filteredScripts = ref<Script[] | null>(null)

// 组织机构下拉选项：取自摄像机与脚本列表的去重 organization 并集
// 摄像机 / 脚本下拉展示数据：筛选态用后端结果，否则用完整列表
const displayCameras = computed(() => filteredCameras.value ?? store.cameras)
const displayScripts = computed(() => filteredScripts.value ?? store.scripts)

const selectedCamera = computed(() => displayCameras.value.find(camera => camera.name === store.selectedCamera))
const cameraInstances = computed(() => new Map(store.cameraAI
  .filter(instance => instance.camera === store.selectedCamera || instance.camera === selectedCamera.value?.id)
  .map(instance => [instance.scriptId, instance])))
const selectableScripts = computed<Script[]>(() => {
  if (selectionBusy.value || selectionError.value || !selectedCamera.value) return []
  // The model selector must include assigned, stopped, disabled and unassigned
  // models. Otherwise the user cannot reach Assign/Enable/Run for a valid model.
  return displayScripts.value
})
const selectedInstance = computed(() => cameraInstances.value.get(store.selectedScriptId))
const modelBusy = ref(false)
const modelError = ref('')

function modelStatus(id: string): string {
  return store.scriptRuns[id]?.status ?? 'stopped'
}

async function prepareModel(): Promise<void> {
  const camera = selectedCamera.value
  const scriptId = store.selectedScriptId
  const projectId = store.projectId
  const orgId = store.activeOrgId
  const instance = selectedInstance.value
  if (!camera || !scriptId || modelBusy.value || isRunning.value) return
  modelBusy.value = true
  modelError.value = ''
  try {
    if (!instance) await addStreamCamera(scriptId, camera.id)
    else if (!instance.enabled) await updateCameraAIRecord(instance.iid, { enabled: true })
    else await runScriptCamera(scriptId, camera.id)
    if (selectedCamera.value?.id === camera.id && scriptId === store.selectedScriptId && projectId === store.projectId && orgId === store.activeOrgId && selectedInstance.value?.enabled) {
      await refreshSelectedScriptRun()
    }
  } catch (reason) {
    if (selectedCamera.value?.id === camera.id && scriptId === store.selectedScriptId && projectId === store.projectId && orgId === store.activeOrgId) {
      modelError.value = reason instanceof Error ? reason.message : String(reason)
    }
  } finally {
    modelBusy.value = false
  }
}

watch(() => store.activeOrgId, () => {
  filteredCameras.value = null
  filteredScripts.value = null
  syncSelectedCamera()
  syncSelectedModel()
})

function syncSelectedCamera(): void {
  if (selectionBusy.value || selectionError.value) return
  if (!displayCameras.value.some((camera) => camera.name === store.selectedCamera)) {
    store.selectedCamera = displayCameras.value[0]?.name ?? ''
  }
}

function syncSelectedModel(): void {
  if (selectionBusy.value) return
  const models = selectableScripts.value
  const current = models.find(model => model.id === store.selectedScriptId)
  const running = models.find(model => store.scriptRuns[model.id]?.status === 'running' && cameraInstances.value.has(model.id))
  const enabled = models.find(model => cameraInstances.value.get(model.id)?.enabled)
  store.selectedScriptId = (running ?? enabled ?? current ?? models[0])?.id ?? ''
}

watch(displayCameras, syncSelectedCamera)
watch(selectableScripts, models => {
  if (!models.some(model => model.id === store.selectedScriptId)) syncSelectedModel()
})

// 预览画面 URL：运行中显示 MJPEG 流；暂停时用快照冻结画面
const currentStreamUrl = computed(() => {
  if (!store.selectedScriptId) return ''
  if (store.previewPaused) {
    return snapshotUrl(store.selectedCamera, store.selectedScriptId, store.previewShowLabels)
  }
  return streamUrl(
    store.selectedCamera,
    store.selectedScriptId,
    store.previewShowLabels,
    false,
    streamEpoch.value,
  )
})

watch(currentStreamUrl, (url, previous) => {
  previewLog('img src changed', { url, previous, paused: store.previewPaused })
})

const previewRois = ref<RoiPolygon[]>([])
const previewFrameWidth = ref(1280)
const previewFrameHeight = ref(720)

// ROI 以归一化坐标存储：渲染时按当前帧尺寸换算成像素（历史像素数据原样），
// 这样预览画面无论分辨率如何，虚线 ROI 都与实际帧边界对齐、不再漂移。
const previewRoisPixel = computed<RoiPolygon[]>(() =>
  previewRois.value.map((roi) => ({
    id: roi.id,
    points: isNormalizedRoiPoints(roi.points)
      ? roi.points.map(([x, y]) => [x * previewFrameWidth.value, y * previewFrameHeight.value] as [number, number])
      : roi.points,
  })),
)

async function loadPreviewRoi(): Promise<void> {
  const scriptId = store.selectedScriptId
  const camera = store.selectedCamera
  const projectId = store.projectId
  const orgId = store.activeOrgId
  if (!scriptId || !camera) {
    previewRois.value = []
    return
  }
  try {
    const roi = await getRoi(scriptId, camera)
    if (scriptId !== store.selectedScriptId || camera !== store.selectedCamera || projectId !== store.projectId || orgId !== store.activeOrgId) return
    previewRois.value = roi.rois.filter((polygon) => polygon.points.length >= 3)
  } catch {
    // A request for the previous selection must not clear the ROI already
    // loaded for the new camera/model.
    if (scriptId !== store.selectedScriptId || camera !== store.selectedCamera || projectId !== store.projectId || orgId !== store.activeOrgId) return
    previewRois.value = []
  }
}

function onPreviewFrameLoad(event: Event): void {
  const image = event.target as HTMLImageElement
  const wasWaiting = !streamHasFrame.value || !!streamErrorMessage.value || streamConnectionError.value
  streamHasFrame.value = true
  streamConnectionError.value = false
  if (wasWaiting) {
    previewLog('first img frame loaded', {
      camera: store.selectedCamera, script: store.selectedScriptId,
      width: image.naturalWidth, height: image.naturalHeight,
      epoch: streamEpoch.value, complete: image.complete,
    })
  }
  if (streamAttempt.value || streamErrorMessage.value) {
    streamAttempt.value = 0
    streamErrorMessage.value = ''
  }
  if (firstFrameTimer !== null) { window.clearTimeout(firstFrameTimer); firstFrameTimer = null }
  if (image.naturalWidth > 0 && image.naturalHeight > 0) {
    // 只有真实分辨率变化（例如断流重连到不同分辨率的源）才更新，避免每帧都
    // 改写尺寸从而触发 previewRoisPixel 重算。
    if (
      image.naturalWidth !== previewFrameWidth.value ||
      image.naturalHeight !== previewFrameHeight.value
    ) {
      previewFrameWidth.value = image.naturalWidth
      previewFrameHeight.value = image.naturalHeight
    }
  }
}

// ---------------------------------------------------------------------------
// Stream recovery
// An <img> MJPEG request that errors (backend 4xx/5xx, dropped connection,
// proxy timeout) is NOT retried by the browser — it stays dead forever. The old
// handler only flipped a flag, so the card showed "Reconnecting…" indefinitely.
// Now: probe the URL to learn why, then reconnect with backoff; stop retrying
// on errors that will not fix themselves and show the reason + a Retry button.
// ---------------------------------------------------------------------------
const STREAM_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000]
// Keep retrying transient MJPEG/proxy failures while Preview is active. Only
// permanent HTTP errors stop the stream; a dropped connection must recover.
const STREAM_MAX_ATTEMPTS = 8
// Transient network/proxy errors must never permanently end an active preview.
// Only an explicit Stop Preview or an authorization/not-found error stops it.
const FIRST_FRAME_TIMEOUT_MS = 15000

const streamAttempt = ref(0)
const streamErrorMessage = ref('')
const streamGaveUp = ref(false)
let streamRetryTimer: number | null = null
let firstFrameTimer: number | null = null
let streamHandlingError = false
let streamProbeController: AbortController | null = null
const previewImage = ref<HTMLImageElement | null>(null)

function clearStreamTimers(): void {
  if (streamRetryTimer !== null) { window.clearTimeout(streamRetryTimer); streamRetryTimer = null }
  if (firstFrameTimer !== null) { window.clearTimeout(firstFrameTimer); firstFrameTimer = null }
}

function armFirstFrameWatchdog(): void {
  if (firstFrameTimer !== null) window.clearTimeout(firstFrameTimer)
  firstFrameTimer = window.setTimeout(() => {
    firstFrameTimer = null
    // Connection opened but no frame arrived (stalled worker / buffering proxy).
    if (previewing.value && !streamHasFrame.value) {
      previewLog('first-frame watchdog expired', {
        camera: store.selectedCamera, script: store.selectedScriptId,
        epoch: streamEpoch.value, url: currentStreamUrl.value,
      })
      void onPreviewFrameError()
    }
  }, FIRST_FRAME_TIMEOUT_MS)
}

/** Reset all recovery state and open a fresh stream connection. */
function restartStream(): void {
  clearStreamTimers()
  streamHandlingError = false
  streamAttempt.value = 0
  streamErrorMessage.value = ''
  streamGaveUp.value = false
  streamHasFrame.value = false
  streamConnectionError.value = false
  streamEpoch.value += 1
  previewLog('stream restarted', {
    camera: store.selectedCamera, script: store.selectedScriptId,
    epoch: streamEpoch.value, running: isRunning.value,
  })
  if (previewing.value) armFirstFrameWatchdog()
}

function stopStreamRecovery(): void {
  clearStreamTimers()
  streamHandlingError = false
  streamProbeController?.abort()
  streamProbeController = null
}

async function onPreviewFrameError(): Promise<void> {
  if (!previewing.value || streamHandlingError || streamGaveUp.value) return
  streamHandlingError = true
  clearStreamTimers()
  streamConnectionError.value = true
  const epoch = streamEpoch.value
  const url = currentStreamUrl.value
  previewLog('img stream error; probing', {
    camera: store.selectedCamera, script: store.selectedScriptId, epoch, url,
  })
  streamProbeController?.abort()
  const probeController = new AbortController()
  streamProbeController = probeController
  const probe = url ? await probeStream(url, 8000, probeController.signal) : { ok: false, status: 0, message: 'No AI model selected.' }
  if (streamProbeController === probeController) streamProbeController = null
  previewLog('stream probe result', { epoch, probe })
  // User switched camera/model or stopped preview while probing: discard.
  if (!previewing.value || epoch !== streamEpoch.value) { streamHandlingError = false; return }

  // 400/401/403/404/422 will not fix themselves by retrying (bad tenant, unknown
  // camera/model, permission). 409/5xx/network/timeouts are usually transient.
  // A dropped MJPEG connection while the worker keeps running is ALWAYS
  // transient: the backend pump reconnects the source on its own, so keep
  // retrying at the max backoff instead of giving up after 8 attempts.
  const permanent = [400, 401, 403, 404, 422].includes(probe.status)
  streamErrorMessage.value = probe.ok
    ? 'Stream connection dropped.'
    : `${probe.status ? `HTTP ${probe.status}: ` : ''}${probe.message}`
  streamAttempt.value += 1
  if (permanent) {
    streamGaveUp.value = true
    streamHandlingError = false
    return
  }
  const delay = STREAM_RETRY_DELAYS_MS[Math.min(streamAttempt.value - 1, STREAM_RETRY_DELAYS_MS.length - 1)]
  previewLog('stream retry scheduled', { attempt: streamAttempt.value, delay, epoch, permanent })
  streamRetryTimer = window.setTimeout(() => {
    streamRetryTimer = null
    streamHandlingError = false
    if (!previewing.value) return
    // Bump the nonce only after the backoff delay — swapping src immediately is
    // what caused the old black-frame reload loop.
    streamHasFrame.value = false
    streamEpoch.value += 1
    previewLog('stream retry opening', { epoch: streamEpoch.value, attempt: streamAttempt.value })
    armFirstFrameWatchdog()
  }, delay)
}

function retryStreamNow(): void {
  if (previewing.value) restartStream()
}

/** Stop the current preview session and invalidate all stale stream callbacks. */
function stopPreview(reason: string): void {
  previewLog('preview stopping', {
    reason,
    camera: store.selectedCamera,
    script: store.selectedScriptId,
    epoch: streamEpoch.value,
  })
  previewing.value = false
  previewImage.value?.removeAttribute('src')
  store.previewPaused = false
  stopStreamRecovery()
  // Any in-flight probe/retry captures the old epoch and must be discarded.
  streamEpoch.value += 1
  streamHasFrame.value = false
  streamConnectionError.value = false
  streamGaveUp.value = false
  streamAttempt.value = 0
  streamErrorMessage.value = ''
}

const streamStatusText = computed(() => {
  if (streamGaveUp.value) return `Unable to load the stream. ${streamErrorMessage.value}`
  if (streamConnectionError.value) {
    const detail = streamErrorMessage.value ? ` (${streamErrorMessage.value})` : ''
    return `Reconnecting to camera… attempt ${Math.min(streamAttempt.value, STREAM_MAX_ATTEMPTS)}${detail}`
  }
  return 'Connecting to camera…'
})

// 画面左下角显示当前预览的真实摄像机与分辨率（原先是写死的装饰文字）
const selectedCameraLabel = computed(() => {
  const camera = store.cameras.find((c) => c.name === store.selectedCamera)
  const resolution = (camera?.resolution ?? '').trim()
  return resolution ? `${store.selectedCamera} • ${resolution}` : store.selectedCamera
})

let pollTimer: number | null = null
let pollInFlight = false

function togglePreview(): void {
  // 仅切换预览显示，绝不启动/停止后端 AI model。后端 model 的运行状态
  // 只在 AI model 页通过 Run/Stop 改变。停止中的 model 不可预览（按钮已禁用）。
  previewLog('preview button clicked', {
    camera: store.selectedCamera, script: store.selectedScriptId,
    running: isRunning.value, active: previewing.value,
    enabled: selectedInstance.value?.enabled,
  })
  if (!previewing.value && !isRunning.value) {
    previewLog('preview refused: worker is not running')
    return
  }
  if (previewing.value) {
    stopPreview('user')
    return
  }
  // A new Preview always starts a live MJPEG session, even if the previous
  // session had been paused on a snapshot.
  store.previewPaused = false
  previewing.value = true
  previewLog('preview state changed', {
    active: previewing.value,
    sessionStart: previewing.value ? new Date().toISOString() : null,
    camera: store.selectedCamera,
    script: store.selectedScriptId,
  })
  if (previewing.value) {
    restartStream()
    void loadPreviewRoi()
    void pollTick()
  }
}

/** 點擊 History 按鈕：記錄 org（name + id）供前後端日誌對照。 */
function openHistory(): void {
  console.log(
    `[history] opened from AI Cam Live — org="${store.activeOrgName || store.activeOrgId}" orgId="${store.activeOrgId}" scriptId="${store.selectedScriptId}" camera="${store.selectedCamera}"`,
  )
  store.showHistory = true
}

/**
 * 轮询只保留两类必要请求：
 * 1. 永远需要：探测 run 状态（worker 可能在别处被启动/停止，Preview 按钮要跟上）。
 * 2. 仅在真正预览时才需要：实时统计（检测事件 / 计数 / 人脸）。
 * 未 preview 时用低频间隔，只查 run 状态，不拉实时统计。
 */
// Preview status and event panels should follow the worker quickly. The video
// itself is an MJPEG stream; these intervals control the accompanying live
// statistics, not the camera frame rate.
const LIVE_POLL_MS = 1000
const IDLE_POLL_MS = 15000

async function pollTick(): Promise<void> {
  // 仅在 Live 页可见时轮询：切到其他 tab（v-show 常驻挂载）后台不发请求。
  if (store.activeTab !== 'demo') return
  // Do not start a second refresh while the previous network request is still
  // running. This keeps the shorter interval from creating request backlogs.
  if (pollInFlight) return
  pollInFlight = true
  try {
    await pollTickInternal()
  } finally {
    pollInFlight = false
  }
}

async function pollTickInternal(): Promise<void> {
  if (!selectedInstance.value?.enabled || modelBusy.value) return
  await refreshSelectedScriptRun()
  const session = previewStart
  if (!session || !isRunning.value) return
  const camera = store.selectedCamera
  const cameraId = store.cameras.find(item => item.name === camera)?.id
  if (!cameraId) return
  const scriptId = store.selectedScriptId
  const start = session.toISOString()
  // Realtime monitoring is intentionally session-scoped. HistoryModal uses
  // its own date-range query and never shares this state.
  const filters = { scriptId, cameraId, start }
  const tasks: Promise<void>[] = [
    // Realtime monitoring and the danmaku overlay share this exact session
    // window. Historical rows remain available through the History dialog.
    listHistoryEvents({ scriptId, cameraId, start, limit: MONITOR_EVENT_LIMIT }).then(async rows => {
      if (session !== previewStart) return
      // The backend already applies the exact script/camera/session filter.
      // Do not parse and filter timestamps a second time here: legacy event
      // formats can be valid server-side but become NaN in the browser.
      monitorEvents.value = rows.map(alertToEvent)
      previewLog('realtime events loaded', {
        camera, cameraId, scriptId, sessionStart: start,
        returned: rows.length,
        displayed: monitorEvents.value.length,
        eventIds: rows.slice(0, 10).map(row => row.event_id),
      })
      if (portTitle.value) return
      const total = await countHistoryEvents({ scriptId, cameraId, start })
      if (session === previewStart) detectionCount.value = total
    }),
  ]
  if (portTitle.value) {
    tasks.push(getPortMonitoring(scriptId, cameraId, start).then(result => {
      if (session === previewStart) portReport.value = result
    }))
    if (isPortCrane.value) tasks.push(getCraneLive(camera, scriptId).then(result => {
      if (session === previewStart) craneLive.value = result
    }))
  } else if (isCountingScript.value) {
    tasks.push(getGateLive(camera, scriptId, start).then(result => {
      if (session === previewStart) gateLive.value = result
    }))
  } else if (isPickupBayScript.value) {
    tasks.push(getPickupBayLive(camera, scriptId).then(result => {
      if (session !== previewStart) return
      const trucks = result.trucks.filter(row => row.entered_at && Date.parse(row.entered_at) >= session.getTime())
      pickupBayLive.value = { ...result, trucks, trucks_in_roi: trucks.length }
    }))
  }
  const results = await Promise.allSettled(tasks)
  if (session !== previewStart) return
  const failed = results.find(result => result.status === 'rejected')
  monitorError.value = failed ? String(failed.reason) : ''
  previewLog('realtime poll completed', {
    camera, scriptId, displayed: monitorEvents.value.length,
    portRecords: portReport.value?.records?.length ?? 0,
    error: monitorError.value || null,
  })
}

function restartPollTimer(): void {
  if (pollTimer) window.clearInterval(pollTimer)
  pollTimer = window.setInterval(() => void pollTick(), previewing.value ? LIVE_POLL_MS : IDLE_POLL_MS)
}

function startPolling(): void {
  restartPollTimer()
  void pollTick()
}

watch(previewing, (active) => {
  previewStart = active ? new Date() : null
  if (!active) stopStreamRecovery()
  monitorEvents.value = []
  detectionCount.value = 0
  monitorError.value = ''
  gateLive.value = null
  craneLive.value = null
  portReport.value = null
  pickupBayLive.value = null
  restartPollTimer()
}, { flush: 'sync' })

function stopPolling(): void {
  if (pollTimer) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
  previewStart = null
  monitorEvents.value = []
  detectionCount.value = 0
  gateLive.value = null
  craneLive.value = null
  portReport.value = null
  pickupBayLive.value = null
}

// ---------------------------------------------------------------------------
// 人员计数实时统计（People Counting 预览）
// ---------------------------------------------------------------------------
// 统计口径与后端一致：ROI 内人数取 worker 最近一帧（检测器已按 ROI 过滤），
// 累计人数与 in/out 都来自后端持久化的 facts，与正式报表同源。
const gateLive = ref<GateLiveInfo | null>(null)
const isCountingScript = computed(() => selectedScript.value?.isCounting === true)
// Pedestrian / Vehicle 在 ROI 内计数（画 ROI，无 IN/OUT）：覆盖 ROI 计数模型
// （isRoiCounting）与旧的隔离线模型（isSegregation），只统计人员/交通工具数量。
const isSegregation = computed(() =>
  selectedScript.value?.isSegregation === true || selectedScript.value?.isRoiCounting === true,
)
const roiPeopleLabel = computed(() => (gateLive.value?.roi_configured ? 'People in ROI (now)' : 'People (now, whole frame)'))

const monitorEvents = ref<EventItem[]>([])
const detectionCount = ref(0)
const monitorError = ref('')
const portReport = ref<PortReport | null>(null)
// 港口实时面板：truck（Port Trunk-detection）与 crane（Port Crane-detection）
// 完全隔离，互不泄漏内容。拆分前的旧模型 port_combined 按相机实例的 view_role
// 判定角色，确保卡车面板标题始终是 "Truck Monitoring" 且绝不出现 crane/container
// 相关读数。
const selectedViewRole = computed(() => selectedInstance.value?.viewRole ?? '')
const isPortCrane = computed(() => {
  const detector = selectedScript.value?.detectorType
  if (detector === 'port_crane') return true
  if (detector === 'port_combined') return selectedViewRole.value === 'crane'
  return false
})
const isPortTruck = computed(() => {
  const detector = selectedScript.value?.detectorType
  if (detector === 'port_terminal') return true
  if (detector === 'port_combined') return selectedViewRole.value !== 'crane'
  return false
})
const portTitle = computed(() => isPortCrane.value ? 'Crane Monitoring'
  : isPortTruck.value ? 'Truck Monitoring' : '')
const craneLive = ref<CraneLiveInfo | null>(null)
const isPickupBayScript = computed(() => selectedScript.value?.isPickupBay === true || selectedScript.value?.detectorType === 'pickup_bay')
const pickupBayLive = ref<PickupBayLiveInfo | null>(null)
const pickupBayThreshold = computed(() => {
  const param = selectedScript.value?.params?.find((item) => item.key === 'STOP_TOO_LONG_THRESHOLD')
  return typeof param?.value === 'number' ? param.value : 120
})
const pickupBayOverdue = computed(() =>
  (pickupBayLive.value?.trucks ?? []).filter((vehicle) => (vehicle.dwell_seconds ?? 0) >= pickupBayThreshold.value),
)

function formatDurationSeconds(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  const s = Math.round(value)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return `${m}m${String(s % 60).padStart(2, '0')}s`
}

function formatTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString('en-GB', { hour12: false })
}

function formatSeconds(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? '…' : `${value.toFixed(1)} s`
}

/**
 * Stable key for the live event rows. Durable events carry ``eventId``; the
 * fallback keeps the key unique enough when an older backend omits it. Stable
 * keys let ``<TransitionGroup>`` animate only *new* rows in instead of
 * re-rendering the whole overlay on every poll.
 */
function feedKey(e: EventItem): string {
  return e.eventId ?? `${e.time}|${e.camera}|${e.name}`
}

// 叠加在 output stream 画面上的最新检测事件（后端按时间倒序返回，取前几条，
// 避免长文本遮挡整个视频区域）。点击任意一条仍可打开 Result detail。
const OVERLAY_EVENT_LIMIT = 5
const overlayEvents = computed<EventItem[]>(() => monitorEvents.value.slice(0, OVERLAY_EVENT_LIMIT))
// The list is a bounded recent view of this preview session. Detections is the
// full count from /api/alerts/count, not merely the number of rendered rows.
const MONITOR_EVENT_LIMIT = 100

// ---------------------------------------------------------------------------
// 实时事件：直接逐条展示（不再按 5 分钟聚合）。点击任意一行打开 Result detail。
// ---------------------------------------------------------------------------
function openEventDetail(e: EventItem): void {
  store.selectedEvent = e
  store.resultDetailFromHistory = false
  store.showResultDetail = true
}

/** 渲染人脸识别结果的检测时刻（后端返回 UTC ISO 时间）。 */
function formatDetectedAt(value: string | null | undefined): string {
  if (!value) return ''
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return parsed.toLocaleTimeString([], { hour12: false })
}

/**
 * People are being detected inside the ROI but no count line has ever been
 * crossed in this run.
 *
 * The usual cause is line placement, not a broken detector: a line drawn close
 * to the frame edge (or across a part of the scene nobody walks through) has no
 * crossing corridor, because a passage needs the *bounding-box centre* to move
 * from one side of the line to the other. The panel stayed silent about this
 * before, so the counters just sat at 0 with no explanation.
 */
const crossLineHint = computed(() => {
  const live = gateLive.value
  if (!live?.running || !live.run_id) return false
  const crossed = live.session.in + live.session.out
  return crossed === 0 && live.roi_people.session > 0
})

watch([() => store.selectedCamera, () => store.selectedScriptId, () => store.activeOrgId, () => store.projectId], () => {
  stopPreview('selection changed')
  modelError.value = ''
  if (store.activeTab === 'demo' && !selectionBusy.value && selectedInstance.value?.enabled) void refreshSelectedScriptRun()
})

watch(() => store.selectedCamera, () => syncSelectedModel())
watch([() => store.selectedCamera, () => store.selectedScriptId], () => void loadPreviewRoi())

// 运行状态与统计保持一致：worker 在别处（本页 Preview 或 AI model 页 Run）
// 启动/停止后，本页自动跟随，无需刷新页面。轮询本身一直运行（见 pollTick）。
watch(isRunning, (running) => {
  if (!running) stopPreview('worker stopped')
})

function togglePause(): void {
  store.previewPaused = !store.previewPaused
  // Pause swaps the <img> to a snapshot URL (and back); start a clean attempt.
  if (previewing.value) restartStream()
}

// Labels toggle changes the stream URL too; reset recovery state with it.
watch(() => store.previewShowLabels, () => { if (previewing.value) restartStream() })

function toggleLabels(): void {
  store.previewShowLabels = !store.previewShowLabels
}

async function snapshot(): Promise<void> {
  const url = snapshotUrl(store.selectedCamera, store.selectedScriptId, store.previewShowLabels)
  try {
    const res = await fetchTenantAsset(url)
    const blob = await res.blob()
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${store.selectedScriptId}-${store.selectedCamera}-snapshot.jpg`
    a.click()
    URL.revokeObjectURL(a.href)
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err))
  }
}

function toggleFullscreen(): void {
  if (document.fullscreenElement) {
    document.exitFullscreen()
  } else {
    document.documentElement.requestFullscreen()
  }
}

onMounted(async () => {
  await Promise.all([loadScripts(), loadCameras(), loadCameraAI()])
  selectionLoading.value = false
  syncSelectedCamera()
  syncSelectedModel()
  // Poll from mount: an already-running worker must show its preview and live
  // statistics immediately, and a worker started elsewhere must be picked up.
  startPolling()
  void loadLiveOrgName()
})

onBeforeUnmount(() => {
  // 只停止轮询：worker 继续运行，回到本页后预览会自动恢复（与用户的
  // 「没有手动 Stop 就一直保持 running」预期一致）。
  stopPolling()
  stopPreview('component unmounted')
})
</script>

<template>
  <section>
    <div class="page-head">
      <div>
        <h1>AI Cam Live</h1>
        <p class="subtitle">Select a configured Script and Camera, then start the Script output stream.</p>
      </div>
      <div class="page-head-meta">
        <span class="eyebrow">LIVE WORKSPACE</span>
        <span class="page-head-meta-value">{{ previewing ? 'Streaming now' : 'Ready to preview' }}</span>
      </div>
    </div>

    <div class="toolbar live-toolbar">
      <div class="field">
        <label for="live-organization">1 · Organization</label>
        <input id="live-organization" :value="liveOrgName || store.activeOrgName || 'Loading…'" readonly />
      </div>
      <div class="field">
        <label for="live-camera">2 · Select camera</label>
        <select id="live-camera" v-model="store.selectedCamera" :disabled="selectionBusy || modelBusy || !!selectionError || !displayCameras.length" :title="store.selectedCamera">
          <option v-if="selectionBusy" :value="store.selectedCamera">Loading cameras...</option>
          <option v-else-if="selectionError" :value="store.selectedCamera">Unable to load cameras</option>
          <option v-else-if="!displayCameras.length" value="">No cameras available</option>
          <option v-for="c in displayCameras" :key="c.id" :value="c.name">
            {{ c.name }} · {{ c.status }}
          </option>
        </select>
      </div>
      <div class="field">
        <label for="live-model">3 · Select AI model</label>
        <select id="live-model" v-model="store.selectedScriptId" :disabled="modelBusy || !selectableScripts.length" :title="selectedScript.name" aria-describedby="live-selection-hint">
          <option v-if="selectionBusy" :value="store.selectedScriptId">Loading AI models...</option>
          <option v-else-if="selectionError" value="">Unable to load AI models</option>
          <option v-else-if="!selectableScripts.length" value="">No AI models available</option>
          <option v-for="s in selectableScripts" :key="s.id" :value="s.id">
            {{ s.name }} · {{ modelStatus(s.id) }}
          </option>
        </select>
      </div>
      <div id="live-selection-hint" class="live-selection-hint" aria-live="polite">
        <span v-if="selectionBusy" class="subtitle">Loading cameras and AI models...</span>
        <span v-else-if="selectionError" class="field-hint">Unable to load camera or AI model lists: {{ selectionError }}</span>
        <span v-else-if="!displayCameras.length" class="field-hint">No cameras available.</span>
        <span v-else-if="modelError" class="field-hint" role="alert">{{ modelError }}</span>
        <span v-else-if="!selectableScripts.length" class="field-hint">No AI models available.</span>
        <span v-else-if="!isRunning" class="subtitle">{{ modelStatus(store.selectedScriptId) }} · {{ store.selectedCamera }}</span>
      </div>
      <div class="stream-state">
        <button v-if="selectableScripts.length && !isRunning" class="btn primary" :disabled="modelBusy" @click="prepareModel">
          {{ modelBusy ? 'Working…' : !selectedInstance ? 'Assign' : !selectedInstance.enabled ? 'Enable' : 'Run' }}
        </button>
        <button
          v-else
          class="btn"
          :class="previewing ? 'dark' : 'primary'"
          :disabled="!isRunning"
          @click="togglePreview"
        >
          {{ previewing ? 'Stop Preview' : 'Preview' }}
        </button>
      </div>
    </div>

    <div class="demo-grid">
      <article class="panel video-card">
        <div class="video-head">
          <span>
            <strong>{{ selectedScript.name }}</strong> ·
            <strong>{{ store.selectedCamera }}</strong> output stream
          </span>
          <span class="live-badge">{{ previewing ? 'LIVE' : 'OFFLINE' }}</span>
        </div>

        <div class="video">
          <div v-if="previewing" class="video-stage">
            <img
              ref="previewImage"
              :src="currentStreamUrl"
              alt="Live detection stream"
              class="video-frame"
              :class="{ 'video-frame-loading': !streamHasFrame }"
              @load="onPreviewFrameLoad"
              @error="onPreviewFrameError"
            />
            <div
              v-if="!streamHasFrame || streamConnectionError || streamGaveUp"
              class="video-stream-status"
              :class="{ 'video-stream-status-error': streamGaveUp }"
              aria-live="polite"
            >
              <span>{{ streamStatusText }}</span>
              <button
                v-if="streamGaveUp || streamConnectionError"
                type="button"
                class="btn video-stream-retry"
                @click="retryStreamNow"
              >Retry now</button>
            </div>
            <svg
              v-if="previewRois.length"
              class="preview-roi-overlay"
              :viewBox="`0 0 ${previewFrameWidth} ${previewFrameHeight}`"
              preserveAspectRatio="xMidYMid meet"
              aria-label="Configured ROI boundary"
            >
              <polygon
                v-for="(roi, index) in previewRoisPixel"
                :key="roi.id ?? index"
                :points="roi.points.map(([x, y]) => `${x},${y}`).join(' ')"
                class="preview-roi-polygon"
              />
              <text
                v-for="(roi, index) in previewRoisPixel"
                :key="`label-${roi.id ?? index}`"
                :x="roi.points[0]?.[0] ?? 0"
                :y="Math.max(24, (roi.points[0]?.[1] ?? 24) - 8)"
                class="preview-roi-label"
              >ROI {{ index + 1 }}</text>
            </svg>
            <!-- 检测结果直接以文字形式叠加在 output stream 画面上（动态进入）。 -->
            <div class="video-event-overlay" aria-live="polite">
              <TransitionGroup name="video-event" tag="div" class="video-event-list">
                <button
                  v-for="e in overlayEvents"
                  :key="feedKey(e)"
                  type="button"
                  class="video-event"
                  :class="{ 'is-alert': !e.ok }"
                  :title="`${e.time} · ${e.camera}\n${e.name}`"
                  @click="openEventDetail(e)"
                >
                  <span class="video-event-time">{{ e.time }}</span>
                  <span class="video-event-text">{{ e.name }}</span>
                  <span v-if="e.confidence" class="video-event-conf">{{ e.confidence }}</span>
                </button>
              </TransitionGroup>
            </div>
          </div>
          <div v-else class="video-placeholder">
            <span v-if="!isRunning">No active preview</span>
            <span v-else>Click “Preview” to view the AI-detected stream.</span>
          </div>
          <span class="video-caption">{{ selectedCameraLabel }}</span>
        </div>

        <div class="video-foot">
          <button class="btn" :disabled="!previewing" @click="togglePause">
            {{ store.previewPaused ? 'Resume' : 'Pause' }}
          </button>
          <button class="btn" :disabled="!previewing" @click="snapshot">Snapshot</button>
          <button class="btn" :disabled="!previewing" @click="toggleLabels">
            {{ store.previewShowLabels ? 'Hide labels' : 'Show labels' }}
          </button>
          <button class="btn" @click="toggleFullscreen">⛶</button>
        </div>
      </article>
    </div>

    <div class="lower-grid">
      <section class="panel events">
        <div class="panel-title">
          <div>
            <h2>Realtime monitoring</h2>
            <p class="subtitle">{{ store.selectedCamera }} · {{ previewing ? 'Current preview' : 'Preview stopped' }}</p>
          </div>
          <div style="display: flex; align-items: end; gap: 12px">
            <button class="btn" @click="openHistory">History</button>
          </div>
        </div>

        <p v-if="monitorError" class="subtitle" style="color: var(--red)" role="alert">{{ monitorError }}</p>
        <div v-if="previewing && !portTitle" class="stat-row">
          <div class="stat">
            <div class="stat-label">Detections</div>
            <div class="stat-value">{{ detectionCount }}</div>
            <span v-if="gateLive?.mode === 'MOCK'" class="gate-live-badge">DEMO</span>
          </div>
          <p v-if="gateLive?.mode === 'MOCK'" class="subtitle">
            The camera is unavailable, so this run uses demo frames. Demo crossings are excluded
            from the counters (and from the stored report).
          </p>
          <template v-if="gateLive && gateLive.running && gateLive.run_id">
            <div class="gate-live-stats">
              <div class="gate-live-stat">
                <span class="gate-live-label">{{ roiPeopleLabel }}</span>
                <strong class="gate-live-value">{{ gateLive.roi_people.now }}</strong>
              </div>
              <div class="gate-live-stat" v-if="isSegregation">
                <span class="gate-live-label">Vehicles (now)</span>
                <strong class="gate-live-value">{{ gateLive.roi_vehicles.now }}</strong>
              </div>
              <div class="gate-live-stat">
                <span class="gate-live-label">People (this preview)</span>
                <strong class="gate-live-value">{{ gateLive.roi_people.session }}</strong>
              </div>
              <div class="gate-live-stat" v-if="isSegregation">
                <span class="gate-live-label">Vehicles (this preview)</span>
                <strong class="gate-live-value">{{ gateLive.roi_vehicles.session }}</strong>
              </div>
              <template v-if="!isSegregation">
                <div class="gate-live-stat">
                  <span class="gate-live-label">IN (this preview)</span>
                  <strong class="gate-live-value in">{{ gateLive.session.in }}</strong>
                </div>
                <div class="gate-live-stat">
                  <span class="gate-live-label">OUT (this preview)</span>
                  <strong class="gate-live-value out">{{ gateLive.session.out }}</strong>
                </div>
              </template>
            </div>
            <div v-if="!isSegregation && gateLive.lines.length" class="gate-live-lines">
              <div v-for="line in gateLive.lines" :key="line.gate_id" class="gate-live-line">
                <span class="gate-live-line-name">{{ line.location || line.gate_id }}</span>
                <span class="gate-live-line-dir">
                  <span class="in">IN {{ line.in }}</span>
                  <span class="out">OUT {{ line.out }}</span>
                  <span class="subtitle">net {{ line.net }}</span>
                </span>
              </div>
            </div>
            <p v-if="!isSegregation" class="subtitle">
              IN = crossing along the drawn arrow (OUT → IN), OUT = crossing against it.
              Counts come from the same facts as the stored report.
            </p>
            <p v-else class="subtitle">
              People and vehicles inside the ROI are counted once per appearance —
              static / slow-moving objects detected across multiple frames are deduplicated.
            </p>
            <p v-if="!isSegregation && crossLineHint" class="subtitle" style="color: var(--yellow, #d29922)">
              {{ gateLive.roi_people.session }} person(s) were detected inside the ROI this preview, but
              nobody has crossed a count line yet. A line can only count a passage when a person’s
              box centre travels from one side of it to the other — redraw the line across the
              actual walking path (a line hugging the frame edge, or the ROI border, is never
              crossed). Use “Draw count line” on the AI model page.
            </p>
          </template>
          <p v-else-if="gateLive && gateLive.running" class="subtitle">
            Waiting for the running worker to report its first frame…
          </p>
        </div>

        <div v-if="previewing && portTitle" class="gate-live">
          <div class="gate-live-head">
            <strong>{{ portTitle }}</strong>
            <span class="subtitle">{{ selectedScript.name }}</span>
            <span v-if="craneLive?.mode === 'MOCK'" class="gate-live-badge">DEMO</span>
          </div>
          <template v-if="portReport">
            <div class="gate-live-stats">
              <div v-if="isPortCrane && craneLive?.running" class="gate-live-stat">
                <span class="gate-live-label">Crane cycle state</span>
                <strong class="gate-live-value">{{ craneLive.state }}</strong>
              </div>
              <div class="gate-live-stat">
                <span class="gate-live-label">Events (this preview)</span>
                <strong class="gate-live-value">{{ portReport.total }}</strong>
              </div>
              <div class="gate-live-stat">
                <span class="gate-live-label">{{ isPortCrane ? 'Avg crane cycle time' : 'Avg truck dwell time' }}</span>
                <strong class="gate-live-value" :style="{ color: isPortCrane ? 'var(--orange)' : 'var(--green)' }">{{ formatDurationSeconds(portReport.average_seconds) }}</strong>
              </div>
            </div>
            <div class="gate-live-lines">
              <div v-for="row in portReport.records" :key="row.id" class="gate-live-line">
                <span class="gate-live-line-name">{{ formatTime(row.time) }} · {{ portEventLabels[row.kind] ?? row.kind }}</span>
                <span class="gate-live-line-dir">{{ formatDurationSeconds(row.seconds) }} · {{ row.status }}</span>
              </div>
            </div>
            <p v-if="!portReport.total" class="subtitle">No events in this preview.</p>
          </template>
          <p v-else-if="!monitorError" class="subtitle">Loading events...</p>
        </div>

        <div v-if="previewing && isPickupBayScript" class="gate-live pickup-bay-live">
          <div class="gate-live-head">
            <strong>{{ selectedScript.name }} · pickup bay dwell</strong>
            <span class="subtitle">Vehicle-only monitoring · no student or collector identification</span>
            <span v-if="pickupBayLive?.mode === 'MOCK'" class="gate-live-badge">DEMO</span>
          </div>
          <template v-if="pickupBayLive">
            <div class="gate-live-stats">
              <div class="gate-live-stat">
                <span class="gate-live-label">Vehicles in pickup bay</span>
                <strong class="gate-live-value">{{ pickupBayLive.trucks_in_roi }}</strong>
              </div>
              <div class="gate-live-stat">
                <span class="gate-live-label">Stop-too-long vehicles</span>
                <strong class="gate-live-value" :class="{ out: pickupBayOverdue.length }">{{ pickupBayOverdue.length }}</strong>
              </div>
              <div class="gate-live-stat">
                <span class="gate-live-label">Threshold</span>
                <strong class="gate-live-value">{{ pickupBayThreshold }}s</strong>
              </div>
            </div>
            <div v-if="pickupBayLive.trucks.length" class="gate-live-lines">
              <div v-for="(vehicle, index) in pickupBayLive.trucks" :key="vehicle.track_id ?? vehicle.entered_at ?? index" class="gate-live-line">
                <span class="gate-live-line-name">Vehicle #{{ vehicle.track_id ?? '—' }}<span class="subtitle">{{ vehicle.entered_at ? `entered ${formatTime(vehicle.entered_at)}` : 'tracking' }}</span></span>
                <span class="gate-live-line-dir" :class="{ 'pickup-bay-overdue': (vehicle.dwell_seconds ?? 0) >= pickupBayThreshold }">
                  <span :class="(vehicle.dwell_seconds ?? 0) >= pickupBayThreshold ? 'out' : 'in'">{{ (vehicle.dwell_seconds ?? 0) >= pickupBayThreshold ? 'STOP TOO LONG' : 'within threshold' }}</span>
                  <span class="subtitle">dwell {{ formatSeconds(vehicle.dwell_seconds) }}</span>
                </span>
              </div>
            </div>
            <p v-else class="subtitle">No vehicle is currently inside the pickup-bay ROI.</p>
          </template>
          <p v-else-if="!monitorError" class="subtitle">Loading vehicles...</p>
        </div>

        <!-- Only this Preview → Stop Preview session is shown here. History
             queries the same durable events independently by date range. -->
        <div v-if="previewing && monitorEvents.length" class="gate-live-lines monitor-records events-list">
          <button
            v-for="e in monitorEvents"
            :key="feedKey(e)"
            type="button"
            class="gate-live-line monitor-record"
            @click="openEventDetail(e)"
          >
            <span class="gate-live-line-name">
              <span>{{ e.time }} · {{ e.name }}</span>
              <span class="subtitle">{{ e.camera }}</span>
            </span>
            <span class="gate-live-line-dir">
              <span v-if="e.confidence" class="in">{{ e.confidence }}</span>
              <span class="subtitle">{{ e.ok ? 'Detected' : 'Needs review' }}</span>
            </span>
          </button>
        </div>
        <p v-else-if="previewing && !monitorError" class="subtitle">No detection events in this preview.</p>
      </section>
    </div>

    <ResultDetailModal />
    <HistoryModal />
  </section>
</template>
