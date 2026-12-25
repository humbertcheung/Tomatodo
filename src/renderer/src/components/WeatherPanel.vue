<script setup>
/**
 * Weather panel for the My Day hero — original implementation.
 * Open-Meteo data via main process; ECharts line/bar charts (real resize),
 * percent precipitation, animated condition icon, severe-weather alerts.
 */
import { ref, onMounted, onBeforeUnmount, computed, watch, nextTick } from 'vue'
import * as echarts from 'echarts'
import { state } from '../store'
import { t } from '../i18n'
import { TriangleAlert } from 'lucide-vue-next'

const data = ref(null)
const view = ref('today') // 'today' | 'week'
const chartEl = ref(null)
let chart = null
let ro = null
let offWeather = null

async function loadWeather() {
  try {
    data.value = await window.api.weather.get()
  } catch {
    data.value = null
    return
  }
  await nextTick()
  mountChart()
  chart?.resize()
}

onMounted(async () => {
  await loadWeather()
  ro = new ResizeObserver(() => chart?.resize())
  if (chartEl.value) ro.observe(chartEl.value)
  // the city / mode / API may have changed in the settings — refetch
  offWeather = window.api.onWeatherChanged?.(() => { loadWeather() })
})
onBeforeUnmount(() => {
  ro?.disconnect()
  offWeather?.()
  chart?.dispose()
  chart = null
})

function iconOf(code) {
  const map = { 0: 'sun', 1: 'sun', 2: 'cloud-sun', 3: 'cloud', 45: 'fog', 48: 'fog', 51: 'rain', 53: 'rain', 55: 'rain', 61: 'rain', 63: 'rain', 65: 'rain', 71: 'snow', 73: 'snow', 75: 'snow', 77: 'snow', 80: 'rain', 81: 'rain', 82: 'rain', 85: 'snow', 86: 'snow', 95: 'storm', 96: 'storm', 99: 'storm' }
  return map[code] || 'cloud'
}
const anim = computed(() => (data.value?.ok ? iconOf(data.value.current.code) : 'cloud'))

// static mini icons for the 7-day axis labels — the same shapes and palette
// as the animated condition icon above, rendered as SVG data URLs so ECharts
// can draw them inside the axis label
const WX_ICON_SVG = {
  sun: '<g stroke="#ffd166" stroke-width="2.4" stroke-linecap="round"><path d="M20 4v5M20 31v5M4 20h5M31 20h5M8.7 8.7l3.5 3.5M27.8 27.8l3.5 3.5M31.3 8.7l-3.5 3.5M12.2 27.8l-3.5 3.5"/></g><circle cx="20" cy="20" r="8" fill="#ffd166"/>',
  'cloud-sun': '<circle cx="27" cy="12" r="6" fill="#ffd166"/><path d="M10 26a6 6 0 0 1 .8-11.9A8 8 0 0 1 26 16.5 5.5 5.5 0 0 1 25.5 26z" fill="#e8ecff"/>',
  cloud: '<path d="M10 26a6 6 0 0 1 .8-11.9A8 8 0 0 1 26 16.5 5.5 5.5 0 0 1 25.5 26z" fill="#e8ecff"/>',
  rain: '<path d="M10 22a6 6 0 0 1 .8-11.9A8 8 0 0 1 26 12.5 5.5 5.5 0 0 1 25.5 22z" fill="#e8ecff"/><g fill="#8ec9ff"><path d="M13 26l-1.6 4h2.4z"/><path d="M20 26l-1.6 4h2.4z"/><path d="M27 26l-1.6 4h2.4z"/></g>',
  snow: '<path d="M10 22a6 6 0 0 1 .8-11.9A8 8 0 0 1 26 12.5 5.5 5.5 0 0 1 25.5 22z" fill="#e8ecff"/><g fill="#cfe8ff"><circle cx="13" cy="27" r="1.6"/><circle cx="20" cy="29" r="1.6"/><circle cx="27" cy="27" r="1.6"/></g>',
  storm: '<path d="M10 20a6 6 0 0 1 .8-11.9A8 8 0 0 1 26 10.5 5.5 5.5 0 0 1 25.5 20z" fill="#c9c9e8"/><path d="M20 22l-4 7h3l-1.6 6 5.6-8h-3.2z" fill="#ffd166"/>',
  fog: '<g stroke="#c9c9e8" stroke-width="2.4" stroke-linecap="round"><path d="M8 16h24M6 22h26M10 28h20"/></g>'
}
function wxIconUrl(name) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">${WX_ICON_SVG[name] || WX_ICON_SVG.cloud}</svg>`
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
}

function mountChart() {
  if (!chartEl.value || chart) return
  // More pixels than the screen has: the canvas is scaled down by the
  // browser, and the text of the chart comes out smooth (the HTML around it
  // is drawn by the system, the chart by the canvas).
  const sharp = Math.min(3, Math.max(2, window.devicePixelRatio || 2) * 1.5)
  chart = echarts.init(chartEl.value, null, { renderer: 'canvas', devicePixelRatio: sharp })
  // probe handle for the dev shot hooks (chart option assertions)
  window.__wxChart = chart
  renderChart()
}
function renderChart() {
  if (!chart) return
  const s = series.value
  if (!s) { chart.clear(); return }
  const x = s.points.map((p) => p.label)
  // 7-day view: each axis label renders as 日期 + 当日天气图标 (rich text with
  // an image fragment — one rich style per day, since each day has its own icon)
  const week = !s.single
  // every point carries the weather of that hour / day — the axis shows it
  // under the time (today) or under the date (7 days)
  const iconUrls = s.points.map((p) => wxIconUrl(iconOf(p.code ?? 3)))
  const axis = {
    // onZero: false — the axis line stays at the bottom of the plot. With a
    // temperature scale that reaches below zero, ECharts would otherwise
    // draw the line at y = 0 (through the middle of the chart).
    axisLine: { lineStyle: { color: 'rgba(255,255,255,0.35)' }, onZero: false },
    axisTick: { show: false },
    axisLabel: {
      interval: 0,          // every label fits — never skip one
      // the labels keep their distance from the axis line
      margin: 15,
      formatter: (val, idx) => '{t|' + val + '}{ic' + idx + '|}',
      rich: {
        t: { color: 'rgba(255,255,255,0.85)', fontSize: 11.5, padding: [0, 3, 0, 0] },
        ...Object.fromEntries(iconUrls.map((u, i) => [
          'ic' + i, { backgroundColor: { image: u }, width: 15, height: 15 }
        ]))
      }
    },
    axisPointer: { show: false }
  }
  // the rain grows from the axis line (the other way round would hang the
  // bars from the top of the plot)
  const rainFromTop = RAIN_FROM_TOP

  const seriesList = []
  if (!s.single) {
    seriesList.push({
      // smoothMonotone 'x': the curve never swings above the warmest or
      // below the coldest point — nothing can leave the axis
      name: '最高温', type: 'line', smooth: true, smoothMonotone: 'x', symbol: 'circle', symbolSize: 6.5,
      data: s.points.map((p) => p.max),
      z: 3,
      lineStyle: { color: '#ffd166', width: 2.6 }, itemStyle: { color: '#ffd166' }, clip: false,
      // the label wears the colour of its line (amber for the warmth) and
      // sits on its own little chip — a shade deeper than the card — so it
      // stays readable even where a rain column runs behind it
      label: { show: true, position: 'top', distance: 8, color: '#ffc44d', fontSize: 11.5, fontWeight: 700, textShadowColor: 'rgba(10,5,30,0.35)', textShadowBlur: 3, backgroundColor: 'rgba(38,34,105,0.55)', borderRadius: 6, padding: [3, 7, 3, 7], formatter: (p) => `${Math.round(p.value)}℃` },
      labelLayout: { hideOverlap: true }
    })
    seriesList.push({
      name: '最低温', type: 'line', smooth: true, smoothMonotone: 'x', symbol: 'circle', symbolSize: 6.5,
      data: s.points.map((p) => p.min),
      z: 3,
      lineStyle: { color: '#4cc9ff', width: 2.6 }, itemStyle: { color: '#4cc9ff' }, clip: false,
      // the lowest temperature, under its line. The scale always starts at
      // -5 °C, so there is room between the line and the axis for it.
      label: { show: true, position: 'bottom', distance: 6, color: '#8fd4ff', fontSize: 11.5, fontWeight: 700, textShadowColor: 'rgba(10,5,30,0.35)', textShadowBlur: 3, backgroundColor: 'rgba(38,34,105,0.55)', borderRadius: 6, padding: [3, 7, 3, 7], formatter: (p) => `${Math.round(p.value)}℃` },
      labelLayout: { hideOverlap: true }
    })
  } else {
    seriesList.push({
      name: '气温', type: 'line', smooth: true, smoothMonotone: 'x',
      symbol: 'circle', symbolSize: 6.5,
      data: s.points.map((p) => p.max),
      z: 3,
      lineStyle: { color: '#ffd166', width: 2.6 },
      clip: false,
      itemStyle: { color: '#ffd166' },
      // origin 'start': the area reaches the axis line (the scale starts at
      // -5 °C, so the area would stop at zero without it)
      areaStyle: { color: 'rgba(255,209,102,0.10)', origin: 'start' },
      label: { show: true, position: 'top', distance: 8, color: '#ffc44d', fontSize: 11.5, fontWeight: 700, textShadowColor: 'rgba(10,5,30,0.35)', textShadowBlur: 3, backgroundColor: 'rgba(38,34,105,0.55)', borderRadius: 6, padding: [3, 7, 3, 7], formatter: (p) => `${Math.round(p.value)}℃` }
    })
  }
  seriesList.push({
    name: '降雨概率', type: 'bar', yAxisIndex: 1, barWidth: s.single ? '62%' : '46%',
    data: s.points.map((p) => p.pop || 0),
    // the higher the probability, the deeper the bar — a whisper at 10%,
    // solid at 100% (both today and 7-day views). The bars are a NEUTRAL
    // white haze: the temperature lines keep the colours (yellow / blue),
    // the rain is the background behind them.
    z: 1,
    itemStyle: {
      borderRadius: [2, 2, 0, 0],
      color: (p) => {
        const pct = Math.max(0, Math.min(100, Number(p.value) || 0)) / 100
        return `rgba(255,255,255,${(0.15 + 0.35 * pct).toFixed(3)})`
      }
    },
    // The percentage, in the old style (small white letters, a soft shadow
    // to survive the light column) — but at the BOTTOM of the column, just
    // above the axis line. In the middle it fought with the temperature
    // lines; down here it sits in the empty band under them, and the
    // temperature labels live on their own little chip, so the two no
    // longer fight for the eye. distance 6 keeps the text clear of the
    // axis line.
    label: {
      show: true, position: 'insideBottom', distance: 6,
      color: 'rgba(255,255,255,0.96)', fontSize: 10, fontWeight: 600,
      textShadowColor: 'rgba(25,15,60,0.55)', textShadowBlur: 4,
      formatter: (p) => (p.value >= 10 ? `${Math.round(p.value)}%` : '')
    },
    labelLayout: { hideOverlap: true }
  })
  chart.setOption({
    // the 7-day view draws the lowest temperature BELOW the line — the
    // grid keeps room for those labels, or they land on the axis labels
    grid: { left: 2, right: 2, top: s.single ? 32 : 34, bottom: s.single ? 30 : 34, containLabel: true },
    tooltip: {
      trigger: 'axis',
      backgroundColor: 'rgba(23,23,48,0.92)',
      borderColor: 'rgba(255,255,255,0.2)',
      textStyle: { color: '#fff', fontSize: 12 },
      valueFormatter: (v) => v
    },
    xAxis: { type: 'category', data: x, boundaryGap: !s.single, ...axis },
    yAxis: [
      // The scale follows the DATA: two degrees of room below the coldest
      // point, three above the warmest. Nothing may stick out of the plot —
      // the line (and its smooth overshoot) always stays inside the axis,
      // and the plot is used to the full height in summer and in winter.
      // (v is the extent of the series: {min, max})
      {
        type: 'value', show: false,
        min: (v) => Math.floor(v.min - 2),
        max: (v) => Math.ceil(v.max + 3)
      },
      // The rain shares the WHOLE plot with the temperature: 0 % stands on
      // the axis line, 100 % at the top of the plot — the same two extremes
      // as the line. (Rain from the top is the other way round: 0 % at the
      // top, the bars hanging down.)
      { type: 'value', show: false, ...(rainFromTop ? { min: 100, max: 0 } : { min: 0, max: 100 }) }
    ],
    series: seriesList
  }, true)
}

/** The rain bars grow from the axis line. The other way round (0 % at the
 *  top, the bars hanging down like rain) was tried and reads worse: the bars
 *  cross the temperature line and cover its labels. Growing from the axis
 *  line, the two share the same extremes — 0 % stands on the axis line,
 *  100 % reaches the top of the plot — so the picture is one thing. */
const RAIN_FROM_TOP = false

const series = computed(() => {
  if (!data.value?.ok) return null
  if (view.value === 'today') {
    // The hour before now, the current hour, then every third hour: the
    // dots, the labels, the bars and the x labels all share that rhythm.
    // The current hour is the SECOND point and carries the label 当前.
    const now = data.value.todayCurrentIndex ?? 1
    const pts = []
    ;(data.value.todayHours || []).forEach((h, i) => {
      if (h.temp === null) return
      if (i > now && (i - now) % 3 !== 0) return
      pts.push({
        label: i === now ? t('wxset.now') : h.label,
        max: h.temp, min: h.temp, pop: h.pop,
        code: h.code ?? 3,
        current: i === now
      })
    })
    return { points: pts, single: true }
  }
  return {
    points: (data.value.days || []).map((d, i) => ({
      label: i === 0 ? '今天' : d.label,
      code: d.code,
      max: d.max, min: d.min, pop: d.pop
    })),
    single: false
  }
})

watch([view, data], async () => {
  await nextTick()
  if (!chart && chartEl.value) mountChart()
  renderChart()
})

// also refresh when data changes elsewhere (settings)
let offChanged = null
onMounted(() => { offChanged = window.api.onDataChanged(async () => { data.value = await window.api.weather.get() }) })
onBeforeUnmount(() => { offChanged?.() })

const fmtT = (v) => (v === null || v === undefined ? '–' : `${Math.round(v)}°`)
</script>

<template>
  <div class="wx wx-loading" v-if="!data"><span class="wx-loading-text">天气加载中…</span></div>
  <div class="wx" v-else-if="data">
    <!-- animated condition icon (top-right) -->
    <div class="wx-anim" :data-anim="anim" aria-hidden="true">
      <!-- sun -->
      <svg v-if="anim === 'sun'" viewBox="0 0 40 40" width="34" height="34">
        <g class="sun-rays">
          <g stroke="#ffd166" stroke-width="2.4" stroke-linecap="round">
            <path d="M20 4v5M20 31v5M4 20h5M31 20h5M8.7 8.7l3.5 3.5M27.8 27.8l3.5 3.5M31.3 8.7l-3.5 3.5M12.2 27.8l-3.5 3.5"/>
          </g>
        </g>
        <circle cx="20" cy="20" r="8" fill="#ffd166"/>
      </svg>
      <!-- cloud / cloud-sun -->
      <svg v-else-if="anim === 'cloud' || anim === 'cloud-sun'" viewBox="0 0 40 40" width="34" height="34">
        <circle v-if="anim === 'cloud-sun'" class="csun" cx="26" cy="12" r="6" fill="#ffd166"/>
        <g class="cloud-drift">
          <path d="M10 26a6 6 0 0 1 .8-11.9A8 8 0 0 1 26 16.5 5.5 5.5 0 0 1 25.5 26z" fill="#e8ecff"/>
        </g>
      </svg>
      <!-- rain -->
      <svg v-else-if="anim === 'rain'" viewBox="0 0 40 40" width="34" height="34">
        <path d="M10 22a6 6 0 0 1 .8-11.9A8 8 0 0 1 26 12.5 5.5 5.5 0 0 1 25.5 22z" fill="#e8ecff"/>
        <g class="rain-drops" fill="#8ec9ff">
          <path d="M13 26l-1.6 4h2.4z"/>
          <path d="M20 26l-1.6 4h2.4z"/>
          <path d="M27 26l-1.6 4h2.4z"/>
        </g>
      </svg>
      <!-- snow -->
      <svg v-else-if="anim === 'snow'" viewBox="0 0 40 40" width="34" height="34">
        <path d="M10 22a6 6 0 0 1 .8-11.9A8 8 0 0 1 26 12.5 5.5 5.5 0 0 1 25.5 22z" fill="#e8ecff"/>
        <g class="snow-flakes" fill="#cfe8ff">
          <circle cx="13" cy="27" r="1.6"/><circle cx="20" cy="29" r="1.6"/><circle cx="27" cy="27" r="1.6"/>
        </g>
      </svg>
      <!-- storm -->
      <svg v-else-if="anim === 'storm'" viewBox="0 0 40 40" width="34" height="34">
        <path d="M10 20a6 6 0 0 1 .8-11.9A8 8 0 0 1 26 10.5 5.5 5.5 0 0 1 25.5 20z" fill="#c9c9e8"/>
        <path class="bolt" d="M20 22l-4 7h3l-1.6 6 5.6-8h-3.2z" fill="#ffd166"/>
      </svg>
      <!-- fog -->
      <svg v-else viewBox="0 0 40 40" width="34" height="34">
        <g class="fog-lines" stroke="#c9c9e8" stroke-width="2.4" stroke-linecap="round">
          <path d="M8 16h24M6 22h26M10 28h20"/>
        </g>
      </svg>
    </div>

    <!-- alerts -->
    <div v-if="data.ok && data.alerts.length" class="wx-alerts">
      <span v-for="a in data.alerts" :key="a" class="wx-alert" :title="a">
        <TriangleAlert :size="10" /> {{ a }}
      </span>
    </div>

    <!-- offline/error -->
    <div v-if="!data.ok" class="wx-empty">{{ t('wxset.unavailable') || '天气服务暂不可用' }}</div>
    <template v-else>
      <!-- current conditions -->
      <div class="wx-now">
        <span class="wx-temp">{{ fmtT(data.current.temp) }}</span>
        <span class="wx-desc">{{ data.current.desc }}</span>
        <span class="wx-meta" :class="{ warn: data.unresolved }">{{ data.unresolved ? (data.city + " · 城市未找到") : data.city }} • 温度{{ Math.round(data.days?.[0]?.min ?? 0) }}℃~{{ Math.round(data.days?.[0]?.max ?? 0) }}℃ • 体感 {{ fmtT(data.current.feels) }} • 湿度 {{ data.current.humidity }}%</span>
      </div>

      <!-- toggle -->
      <div class="wx-tabs">
        <button class="wx-tab" :class="{ on: view === 'today' }" @click="view = 'today'">今天</button>
        <button class="wx-tab" :class="{ on: view === 'week' }" @click="view = 'week'">7 日</button>
      </div>

      <!-- ECharts: temperature lines + precipitation % -->
      <div ref="chartEl" class="wx-chart"></div>
    </template>
  </div>
</template>

<style scoped>
/* merged into the hero card: transparent, no own chrome */
.wx {
  flex: 1 1 auto;
  min-width: 0;
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 18px 0 0;
  color: #fff;
  min-height: 0;
}
/* Weather animations only run while the window is focused — an unfocused
   window still animates in Chromium, which would burn ~30% CPU for nothing. */
html:not(.win-focused) .wx-anim *,
html:not(.win-focused) .wx-anim,
html:not(.win-focused) .wx-loading-text {
  animation: none !important;
}
.wx-anim {
  position: absolute;
  right: 10px; top: 6px;
  pointer-events: none;
}
.sun-rays { transform-origin: 20px 20px; animation: spin 14s steps(24) infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.cloud-drift { animation: drift 4.5s steps(10) infinite alternate; }
@keyframes drift { from { transform: translateX(-1.5px); } to { transform: translateX(2px); } }
.csun { animation: pulse 3s ease-in-out infinite; transform-origin: 26px 12px; }
.rain-drops path { animation: rainfall 1.1s steps(8) infinite; }
.rain-drops path:nth-child(2) { animation-delay: 0.35s; }
.rain-drops path:nth-child(3) { animation-delay: 0.7s; }
@keyframes rainfall { from { transform: translateY(-3px); opacity: 0; } 30% { opacity: 1; } to { transform: translateY(8px); opacity: 0; } }
.snow-flakes circle { animation: snowfall 2.4s steps(12) infinite; }
.snow-flakes circle:nth-child(2) { animation-delay: 0.8s; }
.snow-flakes circle:nth-child(3) { animation-delay: 1.6s; }
@keyframes snowfall { from { transform: translateY(-4px); opacity: 0; } 30% { opacity: 1; } to { transform: translateY(7px); opacity: 0; } }
.bolt { animation: flash 2.2s ease-in-out infinite; }
@keyframes flash { 0%, 88%, 100% { opacity: 1; } 92% { opacity: 0.15; } 96% { opacity: 1; } }
.fog-lines path { animation: fogdrift 3.6s steps(10) infinite alternate; }
.fog-lines path:nth-child(2) { animation-delay: 0.5s; }
.fog-lines path:nth-child(3) { animation-delay: 1s; }
@keyframes fogdrift { from { transform: translateX(-2px); } to { transform: translateX(2px); } }

.wx-loading-text { font-size: 11px; opacity: 0.85; animation: wx-pulse 1.4s steps(6, end) infinite; }
@keyframes wx-pulse { 0%, 100% { opacity: 0.45; } 50% { opacity: 0.95; } }
.wx-alerts { display: flex; flex-wrap: wrap; gap: 4px; padding-right: 46px; }
.wx-alert {
  display: inline-flex; align-items: center; gap: 3px;
  background: rgba(255, 214, 102, 0.92);
  color: #5c4708;
  font-size: 10px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: var(--r-full);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wx-empty { font-size: 11px; opacity: 0.85; padding: 8px 0; }
.wx-now { display: flex; align-items: center; gap: 8px; min-width: 0; padding-right: 46px; }
.wx-temp { font-size: 25px; font-weight: 800; letter-spacing: -0.6px; flex: none; }
.wx-desc { font-size: 13px; font-weight: 600; white-space: nowrap; flex: none; }
.wx-meta.warn { color: #ffd166; }
/* The line is right-aligned and reaches to the LEFT as far as it needs —
   it was cut at 240 px ("湿度 6…"). Only a narrow window shrinks it. */
.wx-meta {
  margin-left: auto;
  flex: 0 1 auto;
  min-width: 0;
  font-size: 11.5px;
  opacity: 0.88;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.wx-tabs { display: flex; gap: 4px; }
.wx-tab {
  border: 1px solid rgba(255, 255, 255, 0.35);
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 12px;
  border-radius: var(--r-full);
  cursor: pointer;
  transition: background var(--t-fast);
  font-family: inherit;
}
.wx-tab.on { background: #fff; color: #7a5cf0; }
.wx-chart {
  min-width: 0;
  width: 100%;
  height: 176px;   /* the chart is the biggest part of the card */
}

/* stacked hero: the parent (.hero.stacked) tunes this via :deep() */
</style>
