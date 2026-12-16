<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { assetUrl, listCameras, listDashboards, listFaces, queryDashboard } from '../api'
import type { Camera, DashboardDefinition, DashboardQueryResult, FaceData } from '../types'
import { formatDisplayConfidence } from '../confidence'
import { store } from '../store'
import PortMonitoring from './PortMonitoring.vue'

const dashboards = ref<DashboardDefinition[]>([])
const catalogLoading = ref(true)
const catalogError = ref(false)
const orgName = ref('')
const cameras = ref<Camera[]>([])
const faceLibrary = ref<FaceData[]>([])
const selectedId = ref('')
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
const portPage = computed(() => selectedId.value === 'crane' || selectedId.value === 'truck' ? selectedId.value : null)
const descriptions: Record<string, string> = {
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

function selectDashboard(id: string): void {
  selectedId.value = id
  resetFilters()
  closeViewer()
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

let disposed = false
onBeforeUnmount(() => { disposed = true })

async function loadCatalog(): Promise<void> {
  catalogLoading.value = true
  catalogError.value = false
  try {
    const response = await listDashboards()
    if (disposed) return
    dashboards.value = response.dashboards
    orgName.value = response.org_name || store.activeOrgName || ''
    selectedId.value = dashboards.value[0]?.id ?? ''
  } catch {
    catalogError.value = true
    return
  } finally {
    catalogLoading.value = false
  }
  if (!selectedId.value) return
  const [cameraResponse, facesResponse] = await Promise.allSettled([
    listCameras(), dashboards.value.some(item => item.id === 'face') ? listFaces() : [],
  ])
  if (cameraResponse.status === 'fulfilled') cameras.value = cameraResponse.value
  if (facesResponse.status === 'fulfilled') faceLibrary.value = facesResponse.value
}

onMounted(loadCatalog)
</script>

<template>
  <section class="dashboard-page" :class="{ 'port-page': portPage }">
    <div class="page-head">
      <div>
        <h1>Dashboards</h1>
        <p v-if="portPage" class="subtitle">Port analytics — crane cycles and truck dwell.</p>
        <p v-else-if="selectedDashboard" class="subtitle">Configurable analytics dashboards. Each AI model provides a dashboard template that is rendered by a shared engine.</p>
      </div>
      <span v-if="orgName && !portPage" class="pill">{{ orgName }}</span>
    </div>

    <p v-if="catalogLoading" role="status">Loading dashboards...</p>
    <div v-else-if="catalogError" role="alert">
      Could not load dashboards.
      <button class="btn" @click="loadCatalog">Retry</button>
    </div>
    <p v-else-if="!selectedDashboard" role="status">No dashboards available for this organization and project.</p>
    <div v-else class="config-layout dashboard-layout">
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

      <KeepAlive>
        <PortMonitoring v-if="portPage" :key="portPage" :dashboard="portPage" :title="selectedDashboard.title" :cameras="cameras" />
      </KeepAlive>
      <section v-if="!portPage" class="panel config-content dashboard-content">
        <div v-if="selectedDashboard" class="dash-head">
          <div>
            <h2>{{ selectedDashboard.title }}</h2>
            <p class="subtitle">{{ descriptions[selectedId] }}</p>
          </div>
          <span class="pill">{{ selectedDashboard.subtitle }}</span>
        </div>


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

<style scoped>
.port-page .page-head { margin-bottom: 12px; }
.port-page h1 { font-size: 22px; line-height: 1.25; }
.port-page .subtitle { margin-top: 3px; line-height: 1.3; }
.port-page .dashboard-layout { gap: 16px; align-items: stretch; }
.port-page .dashboard-side-item { min-height: 49px; padding: 8px 12px; }
.port-page .dashboard-side-item > span:first-child { gap: 2px; }
.port-page .dashboard-side-item small { font-weight: 400; }
.port-page .side-title { padding: 7px 10px; font-size: 11px; letter-spacing: 0; }
@media (min-width: 1001px) {
  .port-page .dashboard-layout { grid-template-columns: 220px minmax(0, 1fr); }
}
@media (max-width: 650px) {
  .port-page .dashboard-side-item { min-width: 155px; padding-inline: 8px; }
}
</style>
