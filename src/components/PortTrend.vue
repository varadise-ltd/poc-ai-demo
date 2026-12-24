<script setup lang="ts">
import { onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Chart, LineController, LineElement, LinearScale, PointElement, Tooltip } from 'chart.js'
import type { PortSession } from '../api'

Chart.register(LineController, LineElement, LinearScale, PointElement, Tooltip)
const props = defineProps<{ sessions: PortSession[]; truck: boolean }>()
const emit = defineEmits<{ select: [session: PortSession] }>()
const canvas = ref<HTMLCanvasElement>()
let chart: Chart<'line', { x: number; y: number }[]> | undefined
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })
const stamp = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'medium' })

function draw() {
  chart?.destroy()
  if (!canvas.value || !props.sessions.length) return
  const sessions = props.sessions
  const data = sessions.map(row => ({ x: Date.parse(row.end), y: row.seconds / 60 }))
  const days = data.map(point => new Date(point.x).toDateString())
  const first = new Date(data[0].x)
  const last = new Date(data[data.length - 1].x)
  // A single visit has identical min/max timestamps; pad the axis so the
  // point remains visible and interactive.
  const axisStart = data.length === 1 ? data[0].x - 30 * 60 * 1000 : first.getTime()
  const axisEnd = data.length === 1 ? data[0].x + 30 * 60 * 1000 : last.getTime()
  const singleDay = first.toDateString() === last.toDateString()
  const ticks: number[] = []
  first.setHours(0, 0, 0, 0)
  last.setHours(24, 0, 0, 0)
  const step = Math.ceil((last.getTime() - first.getTime()) / (7 * 86400000))
  for (const cursor = new Date(first); cursor < last; cursor.setDate(cursor.getDate() + step)) {
    cursor.setHours(12)
    ticks.push(cursor.getTime())
  }
  const color = getComputedStyle(canvas.value).getPropertyValue(props.truck ? '--green' : '--orange').trim()
  chart = new Chart(canvas.value, {
    type: 'line',
    data: { datasets: [{ data, borderColor: color + '66', borderWidth: 1.4,
      segment: {
        borderColor: ({ p0DataIndex, p1DataIndex }) => days[p0DataIndex] === days[p1DataIndex] ? color + '66' : 'transparent',
      },
      pointBackgroundColor: color, pointBorderColor: '#fff', pointBorderWidth: 1.5,
      pointRadius: data.length > 400 ? 2.5 : 5, pointHoverRadius: 6, pointHitRadius: 5 }] },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
      onClick: (_, hits) => { if (hits.length) emit('select', sessions[hits[0].index]) },
      onHover: (_, hits, current) => { current.canvas.style.cursor = hits.length ? 'pointer' : 'default' },
      scales: {
        x: {
          type: 'linear', min: axisStart, max: axisEnd,
          afterBuildTicks(scale) {
            scale.ticks = singleDay ? [0, 4, 8, 12, 16, 20].map(hour => ({ value: new Date(first).setHours(hour) })) : ticks.map(value => ({ value }))
          },
          ticks: {
            maxRotation: 0, maxTicksLimit: 7, color: '#71808c', padding: 8,
            callback(value) {
              const date = new Date(Number(value))
              return singleDay ? clock.format(date) : `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
            },
          },
          title: { display: true, text: props.truck ? 'Date (exit)' : 'Date (loading end)' },
          grid: { color: '#f1f4f7' }, border: { display: false },
        },
        y: {
          type: 'linear', beginAtZero: true, grace: '5%',
          ticks: { maxTicksLimit: 7, color: '#71808c', padding: 8 },
          grid: { color: '#e3e8ed' }, border: { display: false },
        },
      },
      plugins: { tooltip: { displayColors: false, callbacks: {
        title: items => stamp.format(new Date(sessions[items[0].dataIndex].end)),
        label: item => `${sessions[item.dataIndex].camera} · ${item.parsed.y?.toFixed(2)} min`,
      } } },
    },
  })
}

onMounted(draw)
watch(() => props.sessions, draw, { flush: 'post' })
onActivated(() => chart?.resize())
onBeforeUnmount(() => chart?.destroy())
</script>

<template>
  <div class="plot">
    <canvas ref="canvas" role="img" :aria-label="truck ? 'Truck dwell time in minutes by exit' : 'Loading cycle in minutes by loading end'" />
  </div>
</template>

<style scoped>
.plot { position: relative; height: 278px; max-width: 820px; margin: 30px auto 12px; }
.plot::before { content: 'min'; position: absolute; top: -16px; color: var(--muted); font-size: 12px; }
@media (max-width: 650px) { .plot { height: 220px; } }
</style>