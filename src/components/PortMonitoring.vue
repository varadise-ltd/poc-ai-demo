<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { portEventLabels, queryPortAnalytics, queryPortDashboard, type PortAnalytics, type PortReport, type PortSession } from '../api'
import type { Camera, DashboardDefinition } from '../types'

const PortTrend = defineAsyncComponent(() => import('./PortTrend.vue'))
const props = defineProps<{
  dashboard: 'crane' | 'truck'
  title: string
  models: NonNullable<DashboardDefinition['models']>
  cameras: Camera[]
}>()
const scriptId = ref(props.models[0]?.id ?? '')
const isTruck = computed(() => props.dashboard === 'truck')
const presets = { today: 'Today', '7d': 'Last 7 days', '30d': 'Last 30 days', mtd: 'Month to date', custom: 'Custom range' }
const dayFormat = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
const timeFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const pageSize = 20
const preset = ref<keyof typeof presets>('7d')
const cameraIds = ref<string[]>([])
const picker = ref<HTMLDetailsElement>()
const cameraLabel = computed(() => {
  if (!cameraIds.value.length) return 'All cameras'
  if (cameraIds.value.length === 1) return props.cameras.find(camera => camera.id === cameraIds.value[0])?.name
  return `${cameraIds.value.length} cameras`
})
const from = ref('')
const to = ref('')
const analytics = shallowRef<PortAnalytics | null>(null)
const trendDate = ref('')
const sessionDialog = ref<HTMLDialogElement>()
const detailTitle = ref('')
const detailSessions = shallowRef<PortSession[]>([])
const detailPage = ref(1)
const historyOpen = ref(false)
const historyLoading = ref(false)
const historyError = ref('')
const report = ref<PortReport | null>(null)
const loading = ref(false)
const error = ref('')
const page = ref(1)
const invalid = computed(() => preset.value === 'custom' && (!from.value || !to.value || from.value > to.value))

function period() {
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  const end = new Date(start)
  if (preset.value === 'custom') {
    start.setTime(new Date(`${from.value}T00:00:00`).getTime())
    end.setTime(new Date(`${to.value}T00:00:00`).getTime())
  } else if (preset.value === 'mtd') {
    start.setDate(1)
  } else if (preset.value !== 'today') {
    start.setDate(start.getDate() - (preset.value === '7d' ? 6 : 29))
  }
  end.setDate(end.getDate() + 1)
  return { scriptId: scriptId.value, start: start.toISOString(), end: end.toISOString(), cameraIds: [...cameraIds.value] }
}

const applied = ref(period())
const sessions = computed(() => analytics.value?.sessions ?? [])
const dates = computed(() => {
  const days = new Map<string, PortSession[]>()
  for (const session of sessions.value) {
    const day = dayFormat.format(new Date(session.end))
    if (!days.has(day)) days.set(day, [])
    days.get(day)!.push(session)
  }
  return days
})
const points = computed(() => dates.value.get(trendDate.value) ?? sessions.value)
const buckets = computed(() => {
  const bins = Array.from({ length: 11 }, (_, index) => ({
    label: index === 10 ? '10+' : `${index}–${index + 1}`, rows: [] as PortSession[],
  }))
  for (const session of sessions.value) bins[Math.min(10, Math.floor(session.seconds / 60))].rows.push(session)
  return bins
})
const peak = computed(() => Math.max(1, ...buckets.value.map(bin => bin.rows.length)))

function showSessions(title: string, rows: PortSession[]) {
  detailTitle.value = title
  detailSessions.value = rows
  detailPage.value = 1
  sessionDialog.value?.showModal()
}

async function load(nextPage: number) {
  if (historyLoading.value) return
  historyLoading.value = true
  historyError.value = ''
  try {
    console.info('[crane-dashboard] history request', {
      dashboard: props.dashboard,
      scriptId: scriptId.value,
      filters: applied.value,
      limit: pageSize,
      offset: (nextPage - 1) * pageSize,
    })
    report.value = await queryPortDashboard(props.dashboard, applied.value, pageSize, (nextPage - 1) * pageSize)
    console.info('[crane-dashboard] history response', {
      total: report.value.total,
      records: report.value.records.length,
    })
    page.value = nextPage
  } catch (reason) {
    historyError.value = reason instanceof Error ? reason.message : 'Could not load event history.'
  } finally {
    historyLoading.value = false
  }
}

async function loadCraneHistoryAfterSearch(): Promise<void> {
  if (props.dashboard !== 'crane') return
  await load(1)
}

function toggleHistory() {
  historyOpen.value = !historyOpen.value
  if (historyOpen.value && !report.value) void load(1)
}

async function search() {
  if (invalid.value || loading.value || historyLoading.value) return
  if (!scriptId.value) {
    error.value = 'No AI model available for this dashboard.'
    return
  }
  if (picker.value) picker.value.open = false
  loading.value = true
  error.value = ''
  trendDate.value = ''
  report.value = null
  applied.value = period()
  try {
    console.info('[crane-dashboard] analytics request', {
      dashboard: props.dashboard,
      scriptId: scriptId.value,
      filters: applied.value,
    })
    analytics.value = await queryPortAnalytics(props.dashboard, applied.value)
    console.info('[crane-dashboard] analytics response', {
      sessions: analytics.value.sessions.length,
      averageSeconds: analytics.value.average_seconds,
    })
    // Crane Monitoring's table is the visible result area for the selected
    // range. Load it on every Search, not only after the user expands the
    // optional Event history section.
    void loadCraneHistoryAfterSearch()
  } catch (reason) {
    console.error('[crane-dashboard] analytics request failed', {
      dashboard: props.dashboard,
      scriptId: scriptId.value,
      filters: applied.value,
      error: reason instanceof Error ? reason.message : String(reason),
    })
    error.value = reason instanceof Error ? reason.message : 'Could not load monitoring records.'
    analytics.value = null
  } finally {
    loading.value = false
  }
}

function reset() {
  preset.value = '7d'
  cameraIds.value = []
  from.value = to.value = ''
  void search()
}

function duration(seconds: number | null): string {
  if (seconds === null) return '—'
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)} min ${String(whole % 60).padStart(2, '0')} sec`
}

function closePicker(event: Event) {
  if (picker.value && !picker.value.contains(event.target as Node)) picker.value.open = false
}

onMounted(() => {
  document.addEventListener('pointerdown', closePicker)
  void search()
})
onBeforeUnmount(() => document.removeEventListener('pointerdown', closePicker))
</script>

<template>
  <section class="panel config-content dashboard-content port-report" :aria-busy="loading">
    <header class="dash-head"><div>
      <h2>{{ title }}</h2>
      <p class="subtitle">{{ isTruck ? 'Truck visits, dwell time and dwell distribution.' : 'Container loading cycles and crane cycle times.' }}</p>
    </div></header>
    <form @submit.prevent="search">
      <label>AI model
        <select v-if="models.length > 1" v-model="scriptId" :disabled="loading || historyLoading || invalid" @change="search">
          <option v-for="model in models" :key="model.id" :value="model.id">{{ model.name }}</option>
        </select>
        <input v-else readonly :value="models[0]?.name ?? ''" :title="models[0]?.name" />
      </label>
      <label>Date range
        <select v-model="preset"><option v-for="(label, key) in presets" :key="key" :value="key">{{ label }}</option></select>
      </label>
      <template v-if="preset === 'custom'">
        <label>From<input v-model="from" type="date" :max="to" required /></label>
        <label>To<input v-model="to" type="date" :min="from" required /></label>
      </template>
      <div class="camera-field">
        <strong>Camera · Multi-select</strong>
        <details ref="picker" @keydown.esc="picker!.open = false">
          <summary :title="cameraLabel">{{ cameraLabel }}</summary>
          <div class="camera-menu">
            <label><input type="checkbox" :checked="!cameraIds.length" :disabled="!cameraIds.length" @change="cameraIds = []" />All cameras</label>
            <label v-for="camera in cameras" :key="camera.id"><input v-model="cameraIds" type="checkbox" :value="camera.id" />{{ camera.name }}</label>
          </div>
        </details>
      </div>
      <button class="btn primary" :disabled="loading || historyLoading || invalid">Search</button>
      <button class="btn" type="button" :disabled="loading || historyLoading" @click="reset">Reset</button>
    </form>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-else-if="loading" class="dash-empty" role="status">Loading records...</p>
    <template v-else-if="analytics">
      <h3>Summary</h3>
      <div class="port-stats">
        <div v-if="isTruck">
          <strong>Avg no. of trucks per day</strong>
          <b>{{ analytics.trucks_per_day?.toFixed(1) ?? '—' }}</b>
          <small>{{ analytics.entries }} visits · {{ analytics.days }} {{ analytics.days === 1 ? 'day' : 'days' }}</small>
        </div>
        <template v-else>
          <div>
            <strong>Loading cycles</strong>
            <b>{{ analytics.loading_cycles ?? 0 }}</b>
            <small>Container placed on trailer</small>
          </div>
          <div>
            <strong>Unloading cycles</strong>
            <b>{{ analytics.unloading_cycles ?? 0 }}</b>
            <small>Container placed down</small>
          </div>
          <div>
            <strong>Hatch operations</strong>
            <b>{{ analytics.hatch_operations ?? 0 }}</b>
            <small>Hatch-cover handling</small>
          </div>
        </template>
        <div class="average" :class="{ truck: isTruck }">
          <strong>{{ isTruck ? 'Avg truck dwell time' : 'Avg crane cycle time' }}</strong>
          <b>{{ duration(analytics.average_seconds) }}</b>
          <small>{{ isTruck ? 'Entry → exit · per visit' : 'Loading start → end · per cycle' }}</small>
        </div>
      </div>
      <section class="chart-section">
        <div class="chart-head">
          <h3>{{ isTruck ? 'Truck dwell time trend' : 'Loading cycle trend' }}</h3>
          <small>{{ isTruck ? 'By truck exit time' : 'By loading end time' }}</small>
          <button v-if="points.length" class="drill" @click="showSessions(isTruck ? 'Truck visits' : 'Loading cycles', points)">{{ points.length }} {{ isTruck ? 'visits' : 'cycles' }}</button>
        </div>
        <label>Date
          <select v-model="trendDate" :disabled="!sessions.length">
            <option value="">All dates</option>
            <option v-for="day in dates.keys()" :key="day" :value="day">{{ day }}</option>
          </select>
        </label>
        <PortTrend v-if="points.length" :sessions="points" :truck="isTruck" @select="showSessions(isTruck ? 'Truck visit' : 'Loading cycle', [$event])" />
        <p v-else class="dash-empty">No completed {{ isTruck ? 'visits' : 'loading cycles' }} for this selection.</p>
      </section>
      <section v-if="isTruck" class="chart-section">
        <div class="chart-head"><h3>Dwell time distribution</h3><small>1-min buckets (min)</small></div>
        <div v-if="sessions.length" class="distribution">
          <button v-for="bin in buckets" :key="bin.label" :disabled="!bin.rows.length"
            :aria-label="`${bin.label} min: ${bin.rows.length} visits`" @click="showSessions(`Truck visits · ${bin.label} min`, bin.rows)">
            <span class="bar"><i :style="{ '--share': `${100 * bin.rows.length / peak}%` }" /></span>
            <span>{{ bin.label }}</span><b>{{ bin.rows.length }}</b>
          </button>
        </div>
        <p v-else class="dash-empty">No dwell times for this selection.</p>
      </section>
      <dialog ref="sessionDialog" :aria-label="detailTitle" @click.self="sessionDialog?.close()">
        <div class="port-session-details">
          <div class="chart-head"><h3>{{ detailTitle }}</h3><button class="drill" @click="sessionDialog?.close()">Close</button></div>
          <div v-for="row in detailSessions.slice((detailPage - 1) * pageSize, detailPage * pageSize)" :key="row.id" class="session">
            <strong>{{ row.camera }}<template v-if="!isTruck && row.job_type"> · {{ portEventLabels[row.job_type] ?? row.job_type }}</template></strong><b>{{ duration(row.seconds) }}</b>
            <small>{{ isTruck ? 'Entry' : 'Loading start' }}: {{ dayFormat.format(new Date(row.start)) }} {{ timeFormat.format(new Date(row.start)) }}</small>
            <small>{{ isTruck ? 'Exit' : 'Loading end' }}: {{ dayFormat.format(new Date(row.end)) }} {{ timeFormat.format(new Date(row.end)) }}</small>
          </div>
          <div v-if="detailSessions.length > pageSize" class="dash-pager">
            <button class="btn" :disabled="detailPage === 1" @click="detailPage--">Previous</button>
            <span>{{ detailPage }} / {{ Math.ceil(detailSessions.length / pageSize) }}</span>
            <button class="btn" :disabled="detailPage * pageSize >= detailSessions.length" @click="detailPage++">Next</button>
          </div>
        </div>
      </dialog>
      <button v-if="isTruck" class="history" :aria-expanded="historyOpen" @click="toggleHistory">Event history</button>
      <template v-if="isTruck ? historyOpen : true">
      <p v-if="historyError" class="form-error" role="alert">{{ historyError }}</p>
      <p v-else-if="historyLoading" class="dash-empty" role="status">Loading history...</p>
      <template v-else-if="report">
      <div class="table-wrap">
        <table :aria-label="title">
          <thead><tr>
            <th>Date</th><th>Time</th><th>Camera</th>
            <th>{{ isTruck ? 'Event' : 'Cycle type' }}</th><th>{{ isTruck ? 'Dwell' : 'Duration' }}</th><th>Status</th>
          </tr></thead>
          <tbody>
            <tr v-for="row in report.records" :key="row.id">
              <td>{{ dayFormat.format(new Date(row.time)) }}</td>
              <td>{{ timeFormat.format(new Date(row.time)) }}</td>
              <td>{{ row.camera }}</td>
              <td>{{ portEventLabels[row.kind] ?? row.kind }}</td>
              <td>{{ duration(row.seconds) }}</td>
              <td><span :class="row.status">{{ row.status }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="!report.total" class="dash-empty">No records for the selected period and camera.</p>
      <div v-else-if="report.total > pageSize" class="dash-pager">
        <button class="btn" :disabled="page === 1" @click="load(page - 1)">Previous</button>
        <span class="dash-page-info">{{ page }} / {{ Math.ceil(report.total / pageSize) }}</span>
        <button class="btn" :disabled="page * pageSize >= report.total" @click="load(page + 1)">Next</button>
      </div>
      </template>
      </template>
    </template>
  </section>
</template>

<style scoped>
.port-report { padding: 20px; color: var(--navy); }
h2 { font-size: 18px; margin: 0; line-height: 1.25; }
h3, .history { margin: 0; font-size: 14px; font-weight: 700; color: var(--navy); }
.port-report .dash-head { margin-bottom: 14px; padding-bottom: 14px; }
.subtitle { margin-top: 2px; line-height: 1.3; }
form { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; margin: 17px 0 20px; }
label, th, .camera-field strong, .port-stats strong { font-size: 11px; color: var(--muted); font-weight: 700; text-transform: uppercase; letter-spacing: 0; }
label, .camera-field { display: grid; gap: 4px; width: 174px; min-width: 0; }
form > label:first-child { width: 200px; }
select, input, summary { height: 35px; width: 100%; min-width: 0; padding: 0 10px; font-size: 12px; font-weight: 400; text-transform: none; }
details { position: relative; min-width: 0; }
summary { line-height: 33px; border-radius: 5px; border: 1px solid #ccd6e0; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.camera-menu { position: absolute; top: calc(100% + 4px); right: 0; z-index: 5; width: min(255px, 70vw); max-height: 260px; overflow: auto; padding: 5px; border-radius: 6px; border: 1px solid var(--line); background: white; box-shadow: 0 8px 20px #182b421c; }
.camera-menu label { display: flex; align-items: center; gap: 9px; padding: 9px; width: 100%; cursor: pointer; color: var(--navy); font-size: 13px; font-weight: 500; text-transform: none; overflow-wrap: anywhere; }
.camera-menu label:hover { background: var(--orange-soft); }
.camera-menu input { flex: 0 0 15px; width: 15px; height: 15px; margin: 0; accent-color: var(--orange); }
.btn { height: 35px; padding: 0 15px; font-size: 13px; }
.port-stats { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 12px; margin-top: 9px; }
.port-stats > div, .chart-section { padding: 15px 16px; border-radius: 8px; border: 1px solid var(--line); }
.port-stats > div { display: grid; gap: 3px; line-height: 1.25; }
.port-stats b { font-size: 26px; line-height: 1.2; }
.average b { color: var(--orange); }
.average.truck b { color: var(--green); }
small { font-size: 11px; color: var(--muted); }
.chart-section { margin-top: 18px; container-type: inline-size; }
.chart-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 12px; margin-bottom: 13px; }
.chart-section > label { width: 140px; }
.drill, .history, .distribution button { background: transparent; border: 0; padding: 0; }
.drill { margin-left: auto; font-size: 12px; color: var(--navy); text-decoration: underline; text-underline-offset: 3px; }
.history { margin-top: 18px; padding-block: 5px; }
.history::before { content: ''; display: inline-block; border: 5px solid transparent; border-left-color: currentColor; margin-right: 5px; }
.history[aria-expanded="true"]::before { transform: rotate(90deg); transform-origin: 25% center; }
.distribution { display: grid; grid-template-columns: repeat(11, minmax(42px, 1fr)); overflow-x: auto; padding: 6px 0; }
.distribution button { display: grid; gap: 4px; font-variant-numeric: tabular-nums; font-size: 11px; color: var(--muted); }
.distribution b { color: var(--navy); }
.bar { height: 145px; display: flex; align-items: end; justify-content: center; border-bottom: 1px solid var(--line); }
.bar i { width: min(48%, 32px); height: var(--share); background: var(--green); border-radius: 4px 4px 0 0; }
.distribution button:not(:disabled):hover .bar i { background: #137a50; }
.distribution button:disabled { cursor: default; opacity: 1; }
@container (max-width: 470px) {
  .distribution { grid-template-columns: 1fr; }
  .distribution button { grid-template-columns: 36px 1fr 36px; align-items: center; min-height: 32px; font-size: 12px; }
  .distribution .bar { grid-column: 2; grid-row: 1; height: 14px; border: 0; justify-content: start; background: var(--canvas); }
  .bar i { height: 100%; width: var(--share); border-radius: 0 3px 3px 0; }
}
dialog { margin: auto; width: min(470px, 92vw); color: var(--navy); border: 0; padding: 0; border-radius: 8px; max-height: 80dvh; }
dialog::backdrop { background: #132d4759; }
.port-session-details { padding: 0 20px 14px; }
.port-session-details .chart-head { position: sticky; top: 0; padding: 18px 0; margin-bottom: 0; background: white; }
.session { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 5px; font-size: 14px; padding: 13px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.session small { grid-column: 1 / -1; font-size: 12px; }
th, td { padding: 8px 10px; line-height: 1.25; white-space: nowrap; text-align: left; border-bottom: 1px solid var(--line); }
td { font-size: 13px; font-variant-numeric: tabular-nums; }
td:nth-child(3) { white-space: normal; min-width: 110px; overflow-wrap: anywhere; }
td span { display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: 10px; font-weight: 700; }
.OK { background: #e6f6ee; color: #137a50; }
.Watch { background: var(--orange-soft); color: #bd5705; }
.Idle { background: #ffebec; color: #c43238; }
@media (max-width: 650px) {
  .port-report { padding: 12px; }
  form > label, form > label:first-child, .camera-field { width: calc(50% - 5px); }
  .camera-field strong { font-size: 10px; }
  .chart-section { padding: 12px 10px; }
  .port-stats { grid-auto-flow: row; }
  table, tbody { display: block; }
  thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
  tr { display: grid; grid-template-columns: auto auto minmax(0, 1fr); gap: 6px 10px; align-items: center; padding: 10px 0; border-bottom: 1px solid var(--line); }
  td { border: 0; padding: 0; }
  td:nth-child(-n+3) { font-size: 11px; color: var(--muted); }
  td:nth-child(3), td:last-child { min-width: 0; text-align: right; }
  td:nth-child(4) { font-weight: 600; white-space: normal; overflow-wrap: anywhere; }
}
</style>