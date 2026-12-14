<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { assetUrl, listCameras, listDashboards, listFaces, queryCraneDashboard, queryDashboard } from '../api'
import type { CraneDashboardSession } from '../api'
import type { Camera, DashboardDefinition, DashboardQueryResult, FaceData } from '../types'
import { formatDisplayConfidence } from '../confidence'
import { store } from '../store'

const defaultDashboards: DashboardDefinition[] = [
  { id: 'crane', title: 'Crane Loading', subtitle: 'Crane + Truck monitoring' },
  { id: 'face', title: 'Face Recognition New', subtitle: 'Face Recognition New' },
  { id: 'inout', title: 'In / Out', subtitle: 'People Counting' },
  { id: 'ppe', title: 'PPE detection', subtitle: 'PPE detection' },
  { id: 'object', title: 'Human detection', subtitle: 'Human detections grouped by zone' },
  { id: 'segregation', title: 'Pedestrian / Vehicle', subtitle: 'Segregation' },
  { id: 'smoking', title: 'Smoking Detection', subtitle: 'Confirmed smoking incidents' },
  { id: 'fall', title: 'Fall Detection', subtitle: 'Pose-based fall alerts' },
]

const dashboards = ref<DashboardDefinition[]>(defaultDashboards)
const orgName = ref('')
const cameras = ref<Camera[]>([])
const faceLibrary = ref<FaceData[]>([])
const selectedId = ref('face')
const result = ref<DashboardQueryResult | null>(null)
const loading = ref(false)
const error = ref('')
const filters = ref({
  cameraId: 'all',
  personName: 'all',
  matchStatus: 'all' as 'all' | 'matched' | 'unknown',
  violation: 'all',
  direction: 'all' as 'all' | 'in' | 'out',
  objectClass: 'all' as 'all' | 'pedestrian' | 'vehicle',
})
const rangePreset = ref('7d')
const customStart = ref('')
const customEnd = ref('')
const pageSize = ref(20)
const page = ref(1)
const totalPages = computed(() => Math.max(1, Math.ceil((result.value?.total ?? 0) / pageSize.value)))
const pageStart = computed(() => result.value?.total ? (page.value - 1) * pageSize.value + 1 : 0)
const pageEnd = computed(() => Math.min(page.value * pageSize.value, result.value?.total ?? 0))

function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** When switching to a custom range, seed the inputs with the last 7 days. */
watch(rangePreset, (preset) => {
  if (preset === 'custom' && (!customStart.value || !customEnd.value)) {
    const now = new Date()
    const from = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000)
    customStart.value = formatLocalDate(from)
    customEnd.value = formatLocalDate(now)
  }
})

const customRangeError = computed(() => {
  if (rangePreset.value !== 'custom') return ''
  if (customStart.value && customEnd.value && customEnd.value < customStart.value) {
    return 'End date cannot be before start date'
  }
  return ''
})

const selectedDashboard = computed(() => dashboards.value.find((item) => item.id === selectedId.value))
const descriptions: Record<string, string> = {
  crane: 'Truck dwell and crane loading cycles from two complementary camera views.',
  face: 'Who was recognized from the face library, unknown visitors, and per-person records.',
  inout: 'People crossing configured count lines (add-line + direction), per line.',
  ppe: 'People not meeting PPE requirements, with per-violation detail.',
  object: 'Humans detected by the Human detection AI model, grouped by zone with per-detection detail.',
  segregation: 'People and vehicles detected by the Pedestrian / Vehicle Segregation AI model, with per-detection counts.',
  smoking: 'Confirmed smoking incidents with per-event cigarette counts and evidence snapshots.',
  fall: 'Pose-based fall alerts with per-person state, affected cameras and evidence snapshots.',
}
let requestId = 0
const people = computed(() => {
  const values = new Set(result.value?.people ?? (result.value?.records ?? []).map((record) => record.person_name).filter(Boolean) as string[])
  return [...values].sort()
})
const violations = computed(() => {
  const values = new Set(result.value?.violations ?? (result.value?.records ?? []).flatMap((record) => record.violations))
  return [...values].sort()
})
const visibleRecords = computed(() => result.value?.records ?? [])

interface FacePersonGroup {
  name: string
  avatar: string
  lastSeen: string
  cameraCount: number
  eventCount: number
  events: DashboardQueryResult['records']
}

const recognizedPeople = computed<FacePersonGroup[]>(() => {
  const groups = new Map<string, DashboardQueryResult['records']>()
  for (const record of result.value?.records ?? []) {
    if (!record.person_name || record.status !== 'recognized') continue
    const events = groups.get(record.person_name) ?? []
    events.push(record)
    groups.set(record.person_name, events)
  }
  return [...groups.entries()]
    .map(([name, events]) => {
      const profile = faceLibrary.value.find((face) => face.name === name)
      const cameras = new Set(events.map((event) => event.camera_id).filter(Boolean))
      const latest = [...events].sort((a, b) => b.event_time.localeCompare(a.event_time))[0]
      return {
        name,
        avatar: profile?.thumbnail || profile?.image || '',
        lastSeen: latest?.event_time ?? '',
        cameraCount: cameras.size,
        eventCount: events.length,
        events: [...events].sort((a, b) => b.event_time.localeCompare(a.event_time)),
      }
    })
    .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
})

const selectedPerson = ref<string | null>(null)
const selectedPersonGroup = computed(() =>
  recognizedPeople.value.find((person) => person.name === selectedPerson.value) ?? null,
)
const personSnapshotRecords = computed(() =>
  (selectedPersonGroup.value?.events ?? []).filter((record) => record.snapshot_url),
)

function togglePerson(name: string): void {
  selectedPerson.value = selectedPerson.value === name ? null : name
}

// --- Evidence snapshot viewer ---------------------------------------------
// Every detection record carries the annotated frame captured with its event,
// so the same thumbnail + full-view experience works on all four dashboards
// (Face / In-Out / PPE / Human detection). Records without a stored snapshot stay
// visible but the thumbnail is disabled instead of opening an empty lightbox.
const snapshotRecords = computed(() => visibleRecords.value.filter((record) => record.snapshot_url))
const viewerIndex = ref<number | null>(null)
const viewerRecord = computed(() =>
  viewerIndex.value == null ? null : snapshotRecords.value[viewerIndex.value] ?? null,
)

function openSnapshot(record: DashboardQueryResult['records'][number]): void {
  if (!record.snapshot_url) return
  const index = snapshotRecords.value.findIndex((item) => item.record_id === record.record_id)
  viewerIndex.value = index >= 0 ? index : null
}

function closeViewer(): void {
  viewerIndex.value = null
}

function stepViewer(delta: number): void {
  const total = snapshotRecords.value.length
  if (viewerIndex.value == null || total === 0) return
  viewerIndex.value = (viewerIndex.value + delta + total) % total
}

function currentRange(): { start: string; end: string } {
  if (rangePreset.value === 'custom') {
    const start = new Date(`${customStart.value}T00:00:00`)
    const end = new Date(`${customEnd.value}T23:59:59`)
    return { start: start.toISOString(), end: end.toISOString() }
  }
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  if (rangePreset.value === '7d') start.setDate(start.getDate() - 6)
  if (rangePreset.value === '30d') start.setDate(start.getDate() - 29)
  if (rangePreset.value === 'mtd') start.setDate(1)
  const end = new Date()
  end.setHours(24, 0, 0, 0)
  return { start: start.toISOString(), end: end.toISOString() }
}

async function loadDashboard(resetPage = true): Promise<void> {
  if (resetPage) page.value = 1
  console.log(
    `[dashboard] query history records — org="${orgName.value || store.activeOrgName || store.activeOrgId}" orgId="${store.activeOrgId}" dashboard="${selectedId.value}"`,
  )
  const id = ++requestId
  loading.value = true
  error.value = ''
  result.value = null
  if (rangePreset.value === 'custom' && customRangeError.value) {
    error.value = customRangeError.value
    if (id === requestId) loading.value = false
    return
  }
  const { start, end } = currentRange()
  try {
    const response = await queryDashboard(selectedId.value, {
      ...filters.value,
      personName: filters.value.matchStatus === 'unknown' ? 'all' : filters.value.personName,
      start, end,
      ...(selectedId.value === 'face' ? {} : {
        limit: pageSize.value,
        offset: (page.value - 1) * pageSize.value,
      }),
    })
    if (id === requestId) result.value = response
  } catch (err) {
    if (id === requestId) error.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (id === requestId) loading.value = false
  }
}

// 把「为什麽失败」直接说清楚：502/504 来自 nginx 反代（后台上游主机名解析不了），
// 401/403 是登录态，404 才是后端没加载 Dashboard 路由。合在一起写会把排查方向
// 引到错的地方（本地 Tailscale 的 search 网域把 BACKEND_HOST 补坏时，全部 /api
// 都是 502，而不是 404）。
const errorHint = computed(() => {
  const message = error.value
  if (/\b(502|504)\b|bad gateway|gateway time-?out/i.test(message)) {
    return 'The reverse proxy cannot reach the API service (gateway error). Check the nginx upstream: BACKEND_HOST must resolve from the frontend container, and nginx does not expand resolv.conf search domains.'
  }
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|token/i.test(message)) {
    return 'Your session is not authorised; sign in again and retry.'
  }
  if (/\b404\b|not found/i.test(message)) {
    return 'A 404 may mean the running backend has not loaded the Dashboard routes.'
  }
  return 'Check the configured API service.'
})

function resetFilters(): void {
  requestId++
  loading.value = false
  error.value = ''
  filters.value = {
    cameraId: 'all', personName: 'all', matchStatus: 'all', violation: 'all',
    direction: 'all', objectClass: 'all',
  }
  rangePreset.value = '7d'
  customStart.value = ''
  customEnd.value = ''
  page.value = 1
  result.value = null
}

async function changePage(nextPage: number): Promise<void> {
  const bounded = Math.min(Math.max(nextPage, 1), totalPages.value)
  if (bounded === page.value || loading.value || !result.value) return
  page.value = bounded
  await loadDashboard(false)
}

async function changePageSize(value: string): Promise<void> {
  const nextSize = Number(value)
  if (![20, 50, 100].includes(nextSize)) return
  pageSize.value = nextSize
  page.value = 1
  if (result.value) await loadDashboard()
}

async function selectDashboard(id: string): Promise<void> {
  selectedId.value = id
  resetFilters()
  if (id === 'crane' && !craneLoaded.value) await loadCraneDashboard()
}

function formatTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
}

function statusLabel(record: DashboardQueryResult['records'][number]): string {
  if (record.direction) return record.direction.toUpperCase()
  if (record.category === 'segregation') return record.status === 'pedestrian' ? 'Person' : 'Vehicle'
  if (record.violations.length) return record.violations.join(', ')
  return record.status
}

/**
 * 置信度顯示：所有 dashboard 均直接使用後端統一的顯示值。
 */
function displayConfidence(value: number | null): string {
  return formatDisplayConfidence(value)
}

onMounted(async () => {
  const [cameraResponse, facesResponse, dashboardResponse] = await Promise.allSettled([listCameras(), listFaces(), listDashboards()])
  if (cameraResponse.status === 'fulfilled') cameras.value = cameraResponse.value
  if (facesResponse.status === 'fulfilled') faceLibrary.value = facesResponse.value
  if (dashboardResponse.status === 'fulfilled' && dashboardResponse.value.dashboards.length) {
    dashboards.value = dashboardResponse.value.dashboards as DashboardDefinition[]
    orgName.value = dashboardResponse.value.org_name || store.activeOrgName || ''
    if (!dashboards.value.some((dashboard) => dashboard.id === selectedId.value)) {
      selectedId.value = dashboards.value[0].id
    }
  }
  if (selectedId.value === 'crane') await loadCraneDashboard()
})

watch(
  () => store.activeOrgId,
  async () => {
    const [cameraResponse, facesResponse, dashboardResponse] = await Promise.allSettled([listCameras(), listFaces(), listDashboards()])
    if (cameraResponse.status === 'fulfilled') cameras.value = cameraResponse.value
    if (facesResponse.status === 'fulfilled') faceLibrary.value = facesResponse.value
    if (dashboardResponse.status === 'fulfilled' && dashboardResponse.value.dashboards.length) {
      dashboards.value = dashboardResponse.value.dashboards as DashboardDefinition[]
      orgName.value = dashboardResponse.value.org_name || store.activeOrgName || ''
      selectedId.value = dashboards.value.some((dashboard) => dashboard.id === selectedId.value)
        ? selectedId.value
        : dashboards.value[0].id
    }
    await loadDashboard()
    if (selectedId.value === 'crane') await loadCraneDashboard()
  },
)

// ---------------------------------------------------------------------------
// Crane Loading dashboard
// Truck Camera supplies entry/exit; Crane Camera supplies loading start/end.
// ---------------------------------------------------------------------------
interface CraneSession {
  id: string
  truckCamera: string
  craneCamera: string
  entry: string
  exit: string
  loadingStart: string
  loadingEnd: string
  dwellSeconds: number | null
  cycleSeconds: number | null
}

const craneCameras = ref<string[]>([])

const craneSessions = ref<CraneSession[]>([])
const craneAppliedCameras = ref<string[]>([])
const craneLoading = ref(false)
const craneError = ref('')
const craneLoaded = ref(false)
const craneCameraDetails = ref<HTMLDetailsElement | null>(null)

const craneState = reactive({
  cameras: [] as string[],
  dwellBin: null as number | null,
  dwellPage: 1,
  cycleSessionId: null as string | null,
  trendDate: '',
})

const CRANE_PAGE_SIZE = 5
const DWELL_BINS = [0, 300, 600, 900, 1200, 1500, 1800, Infinity]

/** Seconds between two timestamps, or null when either side is missing. */
function durationSeconds(a: string, b: string): number | null {
  if (!a || !b) return null
  const from = new Date(a).getTime()
  const to = new Date(b).getTime()
  if (Number.isNaN(from) || Number.isNaN(to)) return null
  return Math.max(0, Math.round((to - from) / 1000))
}

/** Truck dwell: prefer the fact stored by the truck model, else derive it. */
function sessionDwell(session: CraneSession): number | null {
  return session.dwellSeconds ?? durationSeconds(session.entry, session.exit)
}

/** Crane cycle: only sessions with a real loading window have one. */
function sessionCycle(session: CraneSession): number | null {
  return session.cycleSeconds ?? durationSeconds(session.loadingStart, session.loadingEnd)
}

function fmtClock(value: string): string {
  return value.length >= 16 ? value.slice(11, 16) : '—'
}

function fmtDuration(sec: number | null): string {
  if (sec == null) return '—'
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m} min ${String(s).padStart(2, '0')} sec`
}

function fmtDateTime(value: string): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
}

function dwellBinLabel(i: number): string {
  return i >= 6 ? '≥30' : `${i * 5}–<${(i + 1) * 5}`
}

// The KPI cards, dwell histogram and loading-cycle trend are computed in
// PostgreSQL (see backend ``crane_dashboard``); the browser only renders them.
// ``craneSessions`` is now a single paged slice (LIMIT/OFFSET), so these
// aggregates can no longer be derived from it.
const craneSummaryData = ref({ total: 0, avgDwellSeconds: null as number | null, avgCycleSeconds: null as number | null })
const craneDwellDist = ref<{ counts: number[]; maxBin: number }>({ counts: DWELL_BINS.slice(0, 7).map(() => 0), maxBin: 1 })
const craneTrendSessions = ref<CraneSession[]>([])
const craneDwellDrillSessions = ref<CraneSession[]>([])

const craneFilteredSessions = computed(() => craneSessions.value)

const craneTrendRows = computed(() =>
  craneTrendSessions.value.filter(
    (s) => !craneState.trendDate || s.loadingEnd.slice(0, 10) === craneState.trendDate,
  ),
)

const craneDateOptions = computed(() => {
  const dates = new Set(
    craneTrendSessions.value
      .filter((s) => s.loadingEnd)
      .map((s) => s.loadingEnd.slice(0, 10)),
  )
  return [...dates].sort()
})

const craneDwellDistribution = computed(() => craneDwellDist.value)

function fmtAvgDuration(sec: number | null): string {
  if (sec == null || sec <= 0) return '—'
  return fmtDuration(Math.round(sec))
}

const craneSummary = computed(() => ({
  total: craneSummaryData.value.total,
  avgDwell: fmtAvgDuration(craneSummaryData.value.avgDwellSeconds),
  avgCycle: fmtAvgDuration(craneSummaryData.value.avgCycleSeconds),
}))

// Loading cycle trend points (SVG scatter) + dwell drill + cycle drill.
// The Y axis scales to the longest real cycle so a 25-minute cycle is not
// flattened against a hard-coded 10-minute ceiling.
const craneTrendTopMinutes = computed(() => {
  const maxSeconds = Math.max(0, ...craneTrendRows.value.map((s) => sessionCycle(s) ?? 0))
  return Math.max(10, Math.ceil(maxSeconds / 60 / 2) * 2)
})

const craneTrendPoints = computed(() => {
  const rows = craneTrendRows.value
  const total = rows.length
  const span = craneTrendTopMinutes.value * 60
  return rows.map((s, i) => {
    const seconds = sessionCycle(s) ?? 0
    return {
      x: total <= 1 ? 360 : 55 + (i * 610) / (total - 1),
      y: Math.max(30, Math.min(190, 190 - (seconds / span) * 150)),
      seconds,
      session: s,
      active: craneState.cycleSessionId === s.id,
    }
  })
})

const craneDwellMatches = computed(() => craneDwellDrillSessions.value)

const craneCycleMatch = computed(() => {
  if (!craneState.cycleSessionId) return null
  return craneTrendSessions.value.find((s) => s.id === craneState.cycleSessionId)
    ?? craneSessions.value.find((s) => s.id === craneState.cycleSessionId)
    ?? null
})

function cranePaged(sessions: CraneSession[], page: number): CraneSession[] {
  const total = sessions.length
  const pages = Math.max(1, Math.ceil(total / CRANE_PAGE_SIZE))
  return sessions.slice((Math.min(page, pages) - 1) * CRANE_PAGE_SIZE, Math.min(page, pages) * CRANE_PAGE_SIZE)
}

function toggleCraneCamera(camera: string): void {
  if (craneState.cameras.includes(camera)) {
    craneState.cameras = craneState.cameras.filter((c) => c !== camera)
  } else {
    craneState.cameras = [...craneState.cameras, camera]
  }
}

function selectAllCraneCameras(): void {
  craneState.cameras = [...craneCameras.value]
}

function closeCraneCameraMenu(): void {
  if (craneCameraDetails.value) craneCameraDetails.value.open = false
}

function resetCraneFilters(): void {
  craneState.cameras = [...craneCameras.value]
  craneAppliedCameras.value = [...craneCameras.value]
  craneState.dwellBin = null
  craneState.dwellPage = 1
  craneState.cycleSessionId = null
  craneState.trendDate = ''
}

function selectCraneDwellBin(i: number): void {
  if (craneState.dwellBin === i) {
    craneState.dwellBin = null
    craneDwellDrillSessions.value = []
  } else {
    craneState.dwellBin = i
    craneState.dwellPage = 1
    // 后端按 dwell_bin 在 SQL 内过滤并分页返回匹配会话，前端不再本地过滤。
    void loadCraneDashboard()
  }
}

function selectCraneCycle(id: string): void {
  craneState.cycleSessionId = craneState.cycleSessionId === id ? null : id
}

function craneDrillPage(p: number): void {
  craneState.dwellPage = p
}

function setCraneTrendDate(value: string): void {
  craneState.trendDate = value
}

function craneRange(): { start: string; end: string } {
  return currentRange()
}

async function loadCraneDashboard(): Promise<void> {
  craneError.value = ''
  console.log(
    `[dashboard:crane] query history records — org="${orgName.value || store.activeOrgName || store.activeOrgId}" orgId="${store.activeOrgId}"`,
  )
  if (customRangeError.value) {
    craneError.value = customRangeError.value
    return
  }
  const selectedCameras = [...craneState.cameras]
  const dwellBin = craneState.dwellBin
  closeCraneCameraMenu()
  craneLoading.value = true
  try {
    const { start, end } = craneRange()
    const cameraId = selectedCameras.length && selectedCameras.length !== craneCameras.value.length
      ? selectedCameras.join(',')
      : undefined
    const response = await queryCraneDashboard({ start, end, cameraId, projectId: store.projectId, dwellBin })

    // SQL 计算好的 KPI / 直方图 / 趋势，直接落为渲染数据（不再本地重算）。
    craneSummaryData.value = {
      total: response.total,
      avgDwellSeconds: response.stats[1]?.value ?? null,
      avgCycleSeconds: response.stats[2]?.value ?? null,
    }
    craneDwellDist.value = response.dwell_distribution ?? { counts: DWELL_BINS.slice(0, 7).map(() => 0), maxBin: 1 }

    const mapSession = (session: CraneDashboardSession): CraneSession => ({
      id: session.id,
      truckCamera: session.truck_camera || '',
      craneCamera: session.crane_camera || '',
      entry: session.entry || '',
      exit: session.exit || '',
      loadingStart: session.loading_start || '',
      loadingEnd: session.loading_end || '',
      dwellSeconds: session.dwell_seconds ?? null,
      cycleSeconds: session.cycle_seconds ?? null,
    })

    craneSessions.value = (response.sessions || []).map(mapSession)
    craneTrendSessions.value = (response.trend || []).map(mapSession)
    // dwell_bin 下钻时，sessions 已由后端按桶过滤，直接作为钻取列表。
    craneDwellDrillSessions.value = dwellBin != null ? (response.sessions || []).map(mapSession) : []

    // 摄像机下拉列表来自后端 SQL（全窗口去重），不受分页影响。
    craneCameras.value = response.cameras ?? []
    const available = new Set(craneCameras.value)
    const kept = craneState.cameras.filter((name) => available.has(name))
    craneState.cameras = kept.length ? kept : [...craneCameras.value]
    craneAppliedCameras.value = selectedCameras.filter((name) => available.has(name))
    if (!craneAppliedCameras.value.length) craneAppliedCameras.value = [...craneCameras.value]
    craneState.dwellPage = 1
    craneState.cycleSessionId = null
    craneState.trendDate = ''
    craneLoaded.value = true
  } catch (err) {
    craneError.value = err instanceof Error ? err.message : String(err)
    craneSessions.value = []
    craneCameras.value = []
    craneState.cameras = []
    craneTrendSessions.value = []
    craneDwellDrillSessions.value = []
  } finally {
    craneLoading.value = false
  }
}

// The range preset is shared across dashboards; re-query the fact tables when it
// changes so the Crane page always reflects the visible time window.
watch([rangePreset, customStart, customEnd], () => {
  if (selectedId.value === 'crane') void loadCraneDashboard()
})
// Event list for a session (dwell scope = truck events, cycle scope = crane events).
function craneSessionEvents(session: CraneSession, scope: 'dwell' | 'cycle') {
  const cam = (value: string) => value || '—'
  if (scope === 'dwell') {
    return [
      { ts: session.exit, type: 'Truck Exit', cam: cam(session.truckCamera), dur: sessionDwell(session) },
      { ts: session.entry, type: 'Truck Entry', cam: cam(session.truckCamera), dur: null as number | null },
    ].sort((a, b) => b.ts.localeCompare(a.ts))
  }
  if (sessionCycle(session) == null) return []
  return [
    { ts: session.loadingEnd, type: 'Loading End', cam: cam(session.craneCamera), dur: sessionCycle(session) },
    { ts: session.loadingStart, type: 'Loading Start', cam: cam(session.craneCamera), dur: null as number | null },
  ].sort((a, b) => b.ts.localeCompare(a.ts))
}

const craneDwellEvents = computed(() => craneDwellMatches.value.flatMap((s) => craneSessionEvents(s, 'dwell')))
const craneCycleEvents = computed(() => (craneCycleMatch.value ? craneSessionEvents(craneCycleMatch.value, 'cycle') : []))

</script>

<template>
  <section class="dashboard-page">
    <div class="page-head">
      <div>
        <h1>Dashboards</h1>
        <p class="subtitle">Configurable analytics dashboards. Each AI model provides a dashboard template that is rendered by a shared engine.</p>
      </div>
      <span v-if="orgName" class="pill">{{ orgName }}</span>
    </div>

    <div class="config-layout dashboard-layout">
      <aside class="panel side-list">
        <div class="side-title">Dashboards</div>
        <button
          v-for="dashboard in dashboards"
          :key="dashboard.id"
          class="side-item dashboard-side-item"
          :class="{ active: dashboard.id === selectedId }"
          @click="selectDashboard(dashboard.id)"
        >
          <span>
            <strong>{{ dashboard.title }}</strong>
            <small>{{ dashboard.subtitle }}</small>
          </span>
        </button>
      </aside>

      <section class="panel config-content dashboard-content">
        <div v-if="selectedDashboard" class="dash-head">
          <div>
            <h2>{{ selectedDashboard.title }}</h2>
            <p class="subtitle">{{ descriptions[selectedId] }}</p>
          </div>
          <span class="pill" :class="{ gray: selectedId === 'crane' }">{{ selectedDashboard.subtitle }}</span>
        </div>

        <!-- ===================== Crane Loading dashboard ===================== -->
        <template v-if="selectedId === 'crane'">
          <p class="subtitle crane-note">Truck dwell and crane loading cycles from truck and gantry crane cameras.</p>
          <div class="dash-filters">
            <div class="dash-filter dash-time-filter">
              <label>Date range</label>
              <div class="time-range-control">
                <span class="time-range-icon">◷</span>
                <select aria-label="Date range" v-model="rangePreset">
                  <option value="today">Today</option>
                  <option value="7d">Last 7 days</option>
                  <option value="30d">Last 30 days</option>
                  <option value="mtd">Month to date</option>
                  <option value="custom">Custom range</option>
                </select>
                <span class="time-range-caret">▾</span>
              </div>
              <div v-if="rangePreset === 'custom'" class="custom-range">
                <div class="custom-range-field">
                  <label>Start date</label>
                  <input v-model="customStart" type="date" :max="customEnd || undefined" />
                </div>
                <div class="custom-range-field">
                  <label>End date</label>
                  <input v-model="customEnd" type="date" :min="customStart || undefined" />
                </div>
              </div>
              <p v-if="customRangeError" class="custom-range-error">{{ customRangeError }}</p>
            </div>
            <div class="dash-filter crane-camera-filter">
              <label>Camera · multi-select</label>
                <details ref="craneCameraDetails" class="crane-camera-details">
                <summary class="crane-camera-display">
                  {{ craneState.cameras.length === craneCameras.length ? 'All cameras' : craneState.cameras.length ? `${craneState.cameras.length} cameras selected` : 'Select cameras' }}
                </summary>
                <div class="crane-camera-menu">
                  <label class="dash-check">
                    <input type="checkbox" :checked="craneState.cameras.length === craneCameras.length" @change="selectAllCraneCameras" />
                    All cameras
                  </label>
                  <label v-for="camera in craneCameras" :key="camera" class="dash-check">
                    <input type="checkbox" :checked="craneState.cameras.includes(camera)" @change="toggleCraneCamera(camera)" />
                    {{ camera }}
                  </label>
                </div>
              </details>
            </div>
            <button class="btn primary dashboard-search" :disabled="craneLoading || !!customRangeError" @click="() => void loadCraneDashboard()">{{ craneLoading ? 'Loading…' : 'Search' }}</button>
            <button class="btn dashboard-reset" @click="resetCraneFilters">Reset</button>
          </div>

          <p v-if="craneError" class="form-error dashboard-api-error" role="alert">Crane Loading data is unavailable ({{ craneError }}).</p>
          <div v-else-if="craneLoading && !craneLoaded" class="detail-empty">Loading crane sessions…</div>
          <template v-else>
            <p v-if="craneLoaded && !craneSessions.length" class="detail-empty crane-empty-state">
              No truck visits or crane cycles recorded for this organization in the selected range.
            </p>
            <div class="dash-stats crane-dash-stats kpi-count-3">
              <div class="dash-stat">
                <div class="dash-stat-label">Truck visits</div>
                <div class="dash-stat-value">{{ craneSummary.total.toLocaleString() }}</div>
              </div>
              <div class="dash-stat good">
                <div class="dash-stat-label">Avg truck dwell time</div>
                <div class="dash-stat-value">{{ craneSummary.avgDwell }}</div>
              </div>
              <div class="dash-stat accent">
                <div class="dash-stat-label">Avg crane cycle time</div>
                <div class="dash-stat-value">{{ craneSummary.avgCycle }}</div>
              </div>
            </div>

            <section class="crane-card">
              <div class="dash-sec-head">
                <h3>Dwell time distribution</h3>
                <span class="dash-sec-sub">5-min buckets · click a bar to view matching sessions</span>
              </div>
              <div class="crane-trend dwell-trend">
                <div
                  v-for="(count, i) in craneDwellDistribution.counts"
                  :key="i"
                  class="crane-trend-col clickable"
                  :class="{ active: craneState.dwellBin === i }"
                  role="button"
                  tabindex="0"
                  @click="selectCraneDwellBin(i)"
                >
                  <div
                    class="crane-trend-bar dwell"
                    :style="{ height: `${Math.max(14, Math.round((count / craneDwellDistribution.maxBin) * 150))}px` }"
                  ></div>
                  <span>{{ dwellBinLabel(i) }}</span>
                  <strong>{{ count }}</strong>
                </div>
              </div>
              <div v-if="craneState.dwellBin != null" class="crane-drill">
                <div class="dash-sec-head">
                  <h3>Dwell {{ dwellBinLabel(craneState.dwellBin) }} min</h3>
                  <span class="dash-sec-sub">{{ craneDwellMatches.length }} record{{ craneDwellMatches.length === 1 ? '' : 's' }} · click the chart again to clear</span>
                </div>
                <div v-for="session in cranePaged(craneDwellMatches, craneState.dwellPage)" :key="'dwell-' + session.id" class="crane-session">
                  <div v-for="event in craneSessionEvents(session, 'dwell')" :key="event.type" class="crane-session-row">
                    <div class="frame-mini"></div>
                    <div class="crane-session-main">
                      <div class="crane-session-time">{{ fmtDateTime(event.ts) }}</div>
                      <div class="crane-session-cam">{{ event.cam }}</div>
                    </div>
                    <span class="dash-tag match">{{ event.type }}</span>
                    <span class="crane-session-dur">{{ fmtDuration(event.dur) }}</span>
                  </div>
                </div>
                <div v-if="!craneDwellMatches.length" class="detail-empty">No sessions in this bucket.</div>
                <div v-if="craneDwellMatches.length > CRANE_PAGE_SIZE" class="dash-pager">
                  <button class="btn" :disabled="craneState.dwellPage <= 1" @click="craneDrillPage(craneState.dwellPage - 1)">‹ Prev</button>
                  <span class="dash-page-info">Page {{ craneState.dwellPage }} / {{ Math.ceil(craneDwellMatches.length / CRANE_PAGE_SIZE) }}</span>
                  <button class="btn" :disabled="craneState.dwellPage >= Math.ceil(craneDwellMatches.length / CRANE_PAGE_SIZE)" @click="craneDrillPage(craneState.dwellPage + 1)">Next ›</button>
                </div>
              </div>
            </section>

            <section class="crane-card">
              <div class="dash-sec-head">
                <h3>Loading cycle trend</h3>
                <span class="dash-sec-sub">By loading end time · click a dot to view the session</span>
              </div>
              <div class="crane-trend-filter">
                <div class="dash-filter">
                  <label>Date</label>
                  <select @change="setCraneTrendDate(($event.target as HTMLSelectElement).value)">
                    <option value="">All dates</option>
                    <option v-for="date in craneDateOptions" :key="date" :value="date" :selected="craneState.trendDate === date">{{ date }}</option>
                  </select>
                </div>
              </div>
              <div v-if="craneTrendPoints.length" class="crane-line-chart">
                <svg viewBox="0 0 720 240" role="img" aria-label="Loading cycle duration in minutes by completion time">
                  <text x="14" y="20">min</text>
                  <line v-for="n in 6" :key="n" x1="45" :y1="190 - (n - 1) * 30" x2="690" :y2="190 - (n - 1) * 30" stroke="#e3e8ed" />
                  <text v-for="n in 6" :key="'t' + n" x="32" :y="194 - (n - 1) * 30" text-anchor="end">{{ ((n - 1) * craneTrendTopMinutes) / 5 }}</text>
                  <polyline fill="none" stroke="#f0b98c" stroke-width="1.6" :points="craneTrendPoints.map((p) => `${p.x},${p.y}`).join(' ')" />
                  <g
                    v-for="(point, i) in craneTrendPoints"
                    :key="point.session.id"
                    style="cursor: pointer"
                    @click="selectCraneCycle(point.session.id)"
                  >
                    <circle
                      :cx="point.x"
                      :cy="point.y"
                      :r="point.active ? 7 : 5"
                      :fill="point.active ? '#f47b20' : '#f47b20'"
                      :stroke="point.active ? '#0d2538' : '#fff'"
                      stroke-width="2"
                    >
                      <title>Cycle {{ fmtDuration(point.seconds) }} · {{ fmtClock(point.session.loadingEnd) }}</title>
                    </circle>
                    <text
                      v-if="craneState.cycleSessionId ? point.active : (i % Math.max(1, Math.ceil(craneTrendPoints.length / 10)) === 0 || i === craneTrendPoints.length - 1)"
                      :x="point.x"
                      y="213"
                      text-anchor="middle"
                      :class="point.active ? 'crane-x-active' : 'crane-x-dim'"
                    >
                      {{ fmtClock(point.session.loadingEnd) }}
                    </text>
                  </g>
                  <text x="370" y="237" text-anchor="middle">Loading end time</text>
                </svg>
              </div>
              <div v-else class="dash-empty">
                {{ craneFilteredSessions.length ? 'No completed crane loading cycles for this date - truck visits only.' : 'No truck visits or crane cycles in this range.' }}
              </div>
              <div v-if="craneCycleMatch" class="crane-drill">
                <div class="dash-sec-head">
                  <h3>Loading cycle {{ fmtDuration(sessionCycle(craneCycleMatch)) }} · {{ fmtClock(craneCycleMatch.loadingEnd) }}</h3>
                  <span class="dash-sec-sub">click the dot again to clear</span>
                </div>
                <div class="crane-session">
                  <div v-for="event in craneCycleEvents" :key="event.type" class="crane-session-row">
                    <div class="frame-mini"></div>
                    <div class="crane-session-main">
                      <div class="crane-session-time">{{ fmtDateTime(event.ts) }}</div>
                      <div class="crane-session-cam">{{ event.cam }}</div>
                    </div>
                    <span class="dash-tag loading">{{ event.type }}</span>
                    <span class="crane-session-dur">{{ fmtDuration(event.dur) }}</span>
                  </div>
                </div>
              </div>
            </section>
          </template>
        </template>
        <!-- =================== End Crane Loading dashboard =================== -->

        <template v-if="selectedId !== 'crane'">
        <div class="dash-filters">
          <div class="dash-filter dash-time-filter">
            <label>{{ selectedId === 'face' ? 'Date range' : 'Time range' }}</label>
            <div class="time-range-control">
              <span class="time-range-icon">◷</span>
              <select v-model="rangePreset">
                <option value="today">Today</option>
                <option value="7d">Last 7 days</option>
                <option value="30d">Last 30 days</option>
                <option value="mtd">Month to date</option>
                <option value="custom">Custom range</option>
              </select>
              <span class="time-range-caret">▾</span>
            </div>
            <div v-if="rangePreset === 'custom'" class="custom-range">
              <div class="custom-range-field">
                <label>Start date</label>
                <input v-model="customStart" type="date" :max="customEnd || undefined" />
              </div>
              <div class="custom-range-field">
                <label>End date</label>
                <input v-model="customEnd" type="date" :min="customStart || undefined" />
              </div>
            </div>
            <p v-if="customRangeError" class="custom-range-error">{{ customRangeError }}</p>
          </div>
          <div class="dash-filter">
            <label>Camera</label>
            <select v-model="filters.cameraId">
              <option value="all">All</option>
              <option v-for="camera in cameras" :key="camera.id" :value="camera.name">{{ camera.name }}</option>
            </select>
          </div>
          <div v-if="selectedId === 'face'" class="dash-filter">
            <label>Match status</label>
            <select v-model="filters.matchStatus">
              <option value="all">All</option>
              <option value="matched">Recognized</option>
              <option value="unknown">Unknown</option>
            </select>
          </div>
          <div v-if="selectedId === 'face' && filters.matchStatus !== 'unknown'" class="dash-filter">
            <label>Person</label>
            <select v-model="filters.personName">
              <option value="all">All</option>
              <option v-for="person in people" :key="person" :value="person">{{ person }}</option>
            </select>
          </div>
          <div v-if="selectedId === 'ppe'" class="dash-filter">
            <label>Violation</label>
            <select v-model="filters.violation">
              <option value="all">All</option>
              <option v-for="item in violations" :key="item" :value="item">{{ item }}</option>
            </select>
          </div>
          <div v-if="selectedId === 'inout'" class="dash-filter">
            <label>Direction</label>
            <select v-model="filters.direction">
              <option value="all">All directions</option>
              <option value="in">IN</option>
              <option value="out">OUT</option>
            </select>
          </div>
          <div v-if="selectedId === 'segregation'" class="dash-filter">
            <label>Object type</label>
            <select v-model="filters.objectClass">
              <option value="all">All types</option>
              <option value="pedestrian">Pedestrian</option>
              <option value="vehicle">Vehicle</option>
            </select>
          </div>
          <button class="btn primary dashboard-search" :disabled="loading || Boolean(customRangeError)" @click="() => void loadDashboard()">{{ loading ? 'Loading…' : 'Search' }}</button>
          <button class="btn dashboard-reset" @click="resetFilters">Reset</button>
        </div>

        <div v-if="!result && !loading && !error" class="dashboard-empty-state">
          Set your filters and click Search to view results.
        </div>

        <p v-if="error" class="form-error dashboard-api-error" role="alert">Dashboard data is unavailable ({{ error }}). {{ errorHint }}</p>
        <div v-else-if="loading" class="detail-empty">Loading dashboard records…</div>
        <template v-else-if="result">
          <div
            class="dash-stats"
            :class="{
              'face-dash-stats': selectedId === 'face',
              'ppe-dash-stats': selectedId === 'ppe',
              [`kpi-count-${result.stats.length}`]: true,
            }"
          >
            <div v-for="stat in result.stats" :key="stat.label" class="dash-stat" :class="stat.tone">
              <div class="dash-stat-label">{{ stat.label }}</div>
              <div class="dash-stat-value">{{ stat.value.toLocaleString() }}</div>
            </div>
          </div>

          <template v-if="selectedId === 'face'">
          <div class="face-dashboard-section">
            <div class="dash-sec-head face-section-head">
              <h3>Recognized <span class="dash-count-pill good">{{ result.stats.find((stat) => stat.label === 'Recognized')?.value ?? 0 }}</span></h3>
              <span class="dash-sec-sub">{{ recognizedPeople.length }} people</span>
            </div>
            <div class="face-person-list">
              <div v-for="person in recognizedPeople" :key="person.name" class="face-person-group" :class="{ expanded: selectedPerson === person.name }">
                <button type="button" class="face-person-row" @click="togglePerson(person.name)">
                  <span class="face-person-avatar">
                    <img v-if="person.avatar" :src="person.avatar" :alt="person.name" loading="lazy" />
                    <span v-else>{{ person.name.slice(0, 1).toUpperCase() }}</span>
                  </span>
                  <span class="face-person-main">
                    <strong>{{ person.name }}</strong>
                    <small>Last seen {{ formatTime(person.lastSeen) }} · {{ person.cameraCount }} camera{{ person.cameraCount === 1 ? '' : 's' }}</small>
                  </span>
                  <span class="face-person-count">{{ person.eventCount }}</span>
                  <span class="face-person-chevron" :class="{ open: selectedPerson === person.name }">›</span>
                </button>
                <div v-if="selectedPerson === person.name" class="face-person-events">
                  <div class="face-person-events-head">
                    <strong>{{ person.name }} snapshots</strong>
                    <span>{{ personSnapshotRecords.length }} snapshot{{ personSnapshotRecords.length === 1 ? '' : 's' }} available</span>
                  </div>
                  <div v-for="event in person.events" :key="event.record_id" class="face-event-row">
                    <button
                      type="button"
                      class="dashboard-record-thumb"
                      :class="{ empty: !event.snapshot_url }"
                      :disabled="!event.snapshot_url"
                      :title="event.snapshot_url ? 'View snapshot' : 'No snapshot stored for this record'"
                      @click.stop="openSnapshot(event)"
                    >
                      <img v-if="event.snapshot_url" :src="assetUrl(event.snapshot_url)" :alt="`Snapshot for ${person.name}`" loading="lazy" />
                      <span v-else aria-hidden="true">—</span>
                    </button>
                    <span class="face-event-time">{{ formatTime(event.event_time) }}</span>
                    <span class="face-event-camera">{{ event.camera_id || 'External source' }}</span>
                    <span class="dash-tag match">{{ displayConfidence(event.confidence) }}</span>
                  </div>
                  <div v-if="!person.events.length" class="detail-empty">No recognition events for this person.</div>
                </div>
              </div>
              <div v-if="!recognizedPeople.length" class="detail-empty">No recognized people for the selected filters.</div>
            </div>
          </div>

          <div class="face-dashboard-section face-unknown-section">
            <div class="dash-sec-head face-section-head">
              <h3>Unknown <span class="dash-count-pill bad">{{ result.stats.find((stat) => stat.label === 'Unknown')?.value ?? 0 }}</span></h3>
              <span class="dash-sec-sub">Unrecognized visitors</span>
            </div>
            <div class="dashboard-records">
              <div v-for="record in visibleRecords.filter((item) => item.status === 'unknown')" :key="record.record_id" class="dashboard-record">
                <button
                  type="button"
                  class="dashboard-record-thumb"
                  :class="{ empty: !record.snapshot_url }"
                  :disabled="!record.snapshot_url"
                  :title="record.snapshot_url ? 'View snapshot' : 'No snapshot stored for this record'"
                  @click="openSnapshot(record)"
                >
                  <img v-if="record.snapshot_url" :src="assetUrl(record.snapshot_url)" :alt="`Unknown face ${record.record_id}`" loading="lazy" />
                  <span v-else aria-hidden="true">—</span>
                </button>
                <div class="dashboard-record-time">{{ formatTime(record.event_time) }}</div>
                <div class="dashboard-record-main">
                  <strong>Unknown visitor</strong>
                  <span>{{ record.camera_id || 'External source' }}</span>
                </div>
                <span class="dash-tag nomatch">Unknown</span>
                <strong class="dashboard-confidence">{{ displayConfidence(record.confidence) }}</strong>
              </div>
              <div v-if="!visibleRecords.some((item) => item.status === 'unknown')" class="detail-empty">No unknown visitors for the selected filters.</div>
            </div>
          </div>
          </template>
          <template v-else>
          <div class="dash-sec-head dashboard-records-head">
            <div class="dashboard-records-title">
              <h3>Detection records <span class="dash-count-pill good">{{ result.total }}</span></h3>
              <span class="dash-sec-sub">Showing filtered results</span>
            </div>
            <div class="dashboard-records-tools">
              <span class="dashboard-record-range">{{ pageStart }}–{{ pageEnd }} of {{ result.total }}</span>
              <label class="dash-page-size">
                <span>Rows</span>
                <select :value="pageSize" @change="changePageSize(($event.target as HTMLSelectElement).value)">
                  <option :value="20">20 / page</option>
                  <option :value="50">50 / page</option>
                  <option :value="100">100 / page</option>
                </select>
              </label>
            </div>
          </div>
          <div class="dashboard-records">
            <div v-for="record in visibleRecords" :key="record.record_id" class="dashboard-record">
              <button
                type="button"
                class="dashboard-record-thumb"
                :class="{ empty: !record.snapshot_url }"
                :disabled="!record.snapshot_url"
                :title="record.snapshot_url ? 'View snapshot' : 'No snapshot stored for this record'"
                @click="openSnapshot(record)"
              >
                <img
                  v-if="record.snapshot_url"
                  :src="assetUrl(record.snapshot_url)"
                  :alt="`Snapshot for ${record.record_id}`"
                  loading="lazy"
                />
                <span v-else aria-hidden="true">—</span>
              </button>
              <div class="dashboard-record-time">{{ formatTime(record.event_time) }}</div>
              <div class="dashboard-record-main">
                <strong>{{ record.person_name || record.message }}</strong>
                <span>{{ record.camera_id || 'External source' }} · {{ record.zone || record.gate_id || record.category }}</span>
              </div>
              <span class="dash-tag" :class="record.status === 'unknown' || record.status === 'Smoking' || record.category === 'fall' || record.violations.length ? 'nomatch' : 'match'">{{ statusLabel(record) }}</span>
              <strong class="dashboard-confidence">{{ displayConfidence(record.confidence) }}</strong>
            </div>
            <div v-if="!visibleRecords.length" class="detail-empty">No records for the selected filters.</div>
          </div>
          <div v-if="result.total > pageSize" class="dash-pager dashboard-record-pager">
            <button class="btn" :disabled="page <= 1 || loading" @click="changePage(page - 1)">‹ Previous</button>
            <span class="dash-page-info">Page {{ page }} / {{ totalPages }}</span>
            <button class="btn" :disabled="page >= totalPages || loading" @click="changePage(page + 1)">Next ›</button>
          </div>
          </template>
        </template>
        </template>
      </section>
    </div>

    <div class="detail-modal" :class="{ show: viewerRecord !== null }" @click.self="closeViewer">
      <div v-if="viewerRecord" class="detail-dialog panel snapshot-viewer" style="width: min(920px, 100%)">
        <div class="panel-title">
          <div>
            <h2>Detection snapshot</h2>
            <p class="subtitle">{{ formatTime(viewerRecord.event_time) }} · {{ viewerRecord.camera_id || 'External source' }}</p>
          </div>
          <button class="icon-btn" @click="closeViewer">×</button>
        </div>
        <div class="detail-body">
          <img
            class="snapshot-viewer-image"
            :src="assetUrl(viewerRecord.snapshot_url)"
            :alt="`Snapshot for ${viewerRecord.record_id}`"
          />
          <dl class="snapshot-viewer-meta">
            <div><dt>Time</dt><dd>{{ formatTime(viewerRecord.event_time) }}</dd></div>
            <div><dt>Camera</dt><dd>{{ viewerRecord.camera_id || 'External source' }}</dd></div>
            <div><dt>AI model</dt><dd>{{ viewerRecord.script_id }}</dd></div>
            <div><dt>Status</dt><dd>{{ statusLabel(viewerRecord) }}</dd></div>
            <div v-if="viewerRecord.person_name"><dt>Person</dt><dd>{{ viewerRecord.person_name }}</dd></div>
            <div><dt>Confidence</dt><dd>{{ displayConfidence(viewerRecord.confidence) }}</dd></div>
            <div v-if="viewerRecord.zone"><dt>Zone</dt><dd>{{ viewerRecord.zone }}</dd></div>
            <div v-if="viewerRecord.gate_id"><dt>Gate / line</dt><dd>{{ viewerRecord.gate_id }}</dd></div>
            <div v-if="viewerRecord.violations.length"><dt>Missing PPE</dt><dd>{{ viewerRecord.violations.join(', ') }}</dd></div>
            <div><dt>Mode</dt><dd>{{ viewerRecord.mode }}</dd></div>
            <div><dt>Message</dt><dd>{{ viewerRecord.message }}</dd></div>
            <div><dt>Record</dt><dd>{{ viewerRecord.record_id }}</dd></div>
          </dl>
        </div>
        <div v-if="snapshotRecords.length > 1" class="snapshot-viewer-actions">
          <button class="btn" @click="stepViewer(-1)">← Previous</button>
          <span class="snapshot-viewer-count">{{ (viewerIndex ?? 0) + 1 }} / {{ snapshotRecords.length }}</span>
          <button class="btn" @click="stepViewer(1)">Next →</button>
        </div>
      </div>
    </div>
  </section>
</template>
