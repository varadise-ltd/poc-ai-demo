<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { queryPortDashboard, type PortReport } from '../api'
import type { Camera } from '../types'

const props = defineProps<{ dashboard: 'crane' | 'truck'; title: string; cameras: Camera[] }>()
const isTruck = computed(() => props.dashboard === 'truck')
const presets = { today: 'Today', '7d': 'Last 7 days', '30d': 'Last 30 days', mtd: 'Month to date', custom: 'Custom range' }
const events: Record<string, string> = {
  LOAD: 'Loading', DISCHARGE: 'Unloading', IDLE: 'Idle gap', HATCH: 'Hatch',
  IN_EMPTY: 'In · Empty', IN_LOADED: 'In · Loaded', IN: 'In', LOADED: 'Loaded', OUT: 'Out',
}
const dayFormat = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
const timeFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const pageSize = 20
const preset = ref<keyof typeof presets>('7d')
const cameraId = ref('')
const from = ref('')
const to = ref('')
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
  const label = preset.value === 'custom' ? `${dayFormat.format(start)} – ${dayFormat.format(end)}` : presets[preset.value]
  end.setDate(end.getDate() + 1)
  return { start: start.toISOString(), end: end.toISOString(), cameraId: cameraId.value, label }
}

const applied = ref(period())
async function load(nextPage: number, filters = applied.value) {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    report.value = await queryPortDashboard(props.dashboard, filters, pageSize, (nextPage - 1) * pageSize)
    applied.value = filters
    page.value = nextPage
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : 'Could not load monitoring records.'
    report.value = null
  } finally {
    loading.value = false
  }
}

function search() {
  if (!invalid.value) void load(1, period())
}

function reset() {
  preset.value = '7d'
  cameraId.value = from.value = to.value = ''
  search()
}

function duration(seconds: number | null): string {
  if (seconds === null) return '—'
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
}

onMounted(search)
</script>

<template>
  <section class="panel config-content dashboard-content port-report" :aria-busy="loading">
    <h2>{{ title }}</h2>
    <p class="subtitle">{{ isTruck ? 'Dwell and volume for trucks in ROI' : 'Average cycle performance for the selected period' }}</p>
    <form @submit.prevent="search">
      <label>Date range
        <select v-model="preset"><option v-for="(label, key) in presets" :key="key" :value="key">{{ label }}</option></select>
      </label>
      <template v-if="preset === 'custom'">
        <label>From<input v-model="from" type="date" :max="to" required /></label>
        <label>To<input v-model="to" type="date" :min="from" required /></label>
      </template>
      <label>Camera
        <select v-model="cameraId">
          <option value="">All</option>
          <option v-for="camera in cameras" :key="camera.id" :value="camera.id">{{ camera.name }}</option>
        </select>
      </label>
      <button class="btn primary" :disabled="loading || invalid">Search</button>
      <button class="btn" type="button" :disabled="loading" @click="reset">Reset</button>
    </form>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-else-if="loading" class="dash-empty" role="status">Loading records...</p>
    <template v-else-if="report">
      <div class="port-stats">
        <div>
          <strong>{{ isTruck ? 'Average dwell time' : 'Average cycle time' }}</strong>
          <b>{{ duration(report.average_seconds) }}</b>
          <small>{{ applied.label }}</small>
        </div>
        <div v-if="isTruck">
          <strong>Average no. of trucks</strong>
          <b>{{ report.trucks_per_day ?? '—' }}</b>
          <small>per day</small>
        </div>
      </div>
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
              <td>{{ events[row.kind] ?? row.kind }}</td>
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
  </section>
</template>

<style scoped>
.port-report { padding: 18px; color: var(--navy); }
h2 { font-size: 18px; margin: 0; line-height: 1.25; }
.subtitle { margin-top: 2px; line-height: 1.3; }
form { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; margin: 5px 0 16px; padding-bottom: 14px; border-bottom: 1px solid var(--line); }
label, th, .port-stats strong { font-size: 11px; color: var(--muted); font-weight: 700; text-transform: uppercase; letter-spacing: 0; }
label { display: grid; gap: 3px; width: 140px; min-width: 0; }
select, input { height: 35px; width: 100%; min-width: 0; padding: 0 10px; font-size: 12px; font-weight: 400; text-transform: none; }
.btn { height: 35px; padding: 0 15px; font-size: 13px; }
.port-stats { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 12px; margin-bottom: 14px; }
.port-stats > div { display: grid; gap: 3px; padding: 13px 16px; line-height: 1.25; border-radius: 8px; background: var(--canvas); border: 1px solid var(--line); }
.port-stats b { color: var(--orange); font-size: 24px; line-height: 1.2; }
.port-stats > div + div b { color: var(--green); }
small { font-size: 11px; color: var(--muted); }
th, td { padding: 8px 10px; line-height: 1.25; white-space: nowrap; text-align: left; border-bottom: 1px solid var(--line); }
td { font-size: 13px; font-variant-numeric: tabular-nums; }
td:nth-child(3) { white-space: normal; min-width: 110px; overflow-wrap: anywhere; }
td span { display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: 10px; font-weight: 700; }
.OK { background: #e6f6ee; color: #137a50; }
.Watch { background: var(--orange-soft); color: #bd5705; }
.Idle { background: #ffebec; color: #c43238; }
@media (max-width: 650px) {
  .port-report { padding: 12px; }
  label { width: calc(50% - 5px); }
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