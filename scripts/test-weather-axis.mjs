/**
 * The weather chart's Y axis — the scale follows the data.
 *
 *   - nothing may stick out of the plot (the line and the columns stay
 *     inside the axis)
 *   - two degrees of room below the coldest point, three above the warmest
 *   - the same for the today view and the 7 day view
 *
 * Run it with:  npm run test:weather-axis
 */
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.argv[2] || 9975)

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
let next = 1

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const local = new Map()
    ws.onopen = () => resolve({
      send(method, params = {}) {
        const id = next++
        return new Promise((res, rej) => {
          local.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)))
          ws.send(JSON.stringify({ id, method, params }))
        })
      }
    })
    ws.onerror = reject
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id && local.has(m.id)) { local.get(m.id)(m); local.delete(m.id) }
    }
  })
}
async function evaluate(client, expression, awaitPromise = true) {
  const r = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  return r.result.value
}

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? '  — ' + detail : ''}`)
}

const profile = path.join('/tmp', 'weather-axis-profile')
rmSync(profile, { recursive: true, force: true })
mkdirSync(profile, { recursive: true })
const app = spawn(path.join(ROOT, 'node_modules/.bin/electron'), [
  ROOT, `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, '--mute-audio'
], { cwd: ROOT, stdio: 'ignore', detached: true, env: { ...process.env, TODOMENU_DEMO: '1', TODOMENU_KEEP: '1', TODOMENU_TEST: '1' } })
app.unref()

const listTargets = async () => (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).filter((t) => t.type === 'page')

/** push a synthetic temperature series into the chart and read the axis */
const probeAxis = (main, values) => evaluate(main, `(() => {
  const chart = window.__wxChart;
  if (!chart) return { missing: true };
  const opt = chart.getOption();
  // every temperature line gets the same test values (the scale is
  // computed over all the series of that axis) — merged BY NAME, replacing
  // the whole series array would break the axis binding
  const lines = opt.series.filter((s) => s.type === 'line');
  const line = lines[0];
  chart.setOption({ series: lines.map((s) => ({ name: s.name, data: ${JSON.stringify(values)} })) }, false);
  // the computed scale of the temperature axis
  const model = chart.getModel();
  const axis = model.getComponent('yAxis', 0);
  const extent = axis.axis.scale.getExtent();
  const grid = model.getComponent('grid').coordinateSystem.getRect();
  const data = ${JSON.stringify(values)};
  return {
    min: extent[0],
    max: extent[1],
    dataMin: Math.min(...data),
    dataMax: Math.max(...data),
    grid: { top: Math.round(grid.y), bottom: Math.round(grid.y + grid.height) },
    smoothMonotone: line.smoothMonotone
  };
})()`)

try {
  let main = null
  for (let i = 0; i < 80; i++) {
    try {
      const t = await listTargets()
      if (t.length) { main = await connect(t[0].webSocketDebuggerUrl); break }
    } catch { /* not up yet */ }
    await pause(300)
  }
  if (!main) throw new Error('the app did not come up')
  for (let i = 0; i < 60; i++) {
    if (await evaluate(main, '!!(window.__todoDebug && window.__todoDebug.state && window.__todoDebug.state.ready)')) break
    await pause(200)
  }
  await pause(1200)

  // the my day view (the weather card with the today chart)
  await evaluate(main, `(() => {
    window.__todoDebug.switchMode('todo');
    window.__todoDebug.openView('smart', 'myday');
    return 1;
  })()`)
  for (let i = 0; i < 40; i++) {
    if (await evaluate(main, '!!window.__wxChart')) break
    await pause(300)
  }
  await pause(1500)

  const cases = [
    { name: 'a summer day', values: [24, 26, 28, 27, 25] },
    { name: 'a narrow range', values: [15, 16, 15.5, 16.2] },
    { name: 'a cold day', values: [-3, -1, 0, -2] },
    { name: 'a wide range', values: [-5, 12, 30, 8] }
  ]

  for (const c of cases) {
    const r = await probeAxis(main, c.values)
    if (r.missing) throw new Error('the chart is missing')
    console.log(`  ${c.name}: data ${r.dataMin}…${r.dataMax}℃ → axis ${r.min}…${r.max}`)
    check(`the axis keeps ${c.name} inside the plot`, r.min < r.dataMin && r.max > r.dataMax,
      `axis ${r.min}…${r.max} vs data ${r.dataMin}…${r.dataMax}`)
    check(`the axis leaves room below the coldest point (${c.name})`, r.dataMin - r.min >= 2 && r.dataMin - r.min <= 4.01,
      `${r.dataMin - r.min} degrees`)
    check(`the axis leaves room above the warmest point (${c.name})`, r.max - r.dataMax >= 3 && r.max - r.dataMax <= 4.01,
      `${r.max - r.dataMax} degrees`)
    check(`the curve cannot overshoot (${c.name})`, r.smoothMonotone === 'x', String(r.smoothMonotone))
  }

  // the 7 day view uses the same scale rule
  await evaluate(main, `(() => {
    const tab = [...document.querySelectorAll('.wx-tab')].find((x) => (x.textContent || '').includes('7'));
    if (tab) tab.click();
    return 1;
  })()`)
  await pause(1500)
  const week = await probeAxis(main, [11, 14, 19, 8, -2, 6, 13])
  console.log(`  the 7 day view: data ${week.dataMin}…${week.dataMax}℃ → axis ${week.min}…${week.max}`)
  check('the 7 day view keeps the data inside the axis', week.min < week.dataMin && week.max > week.dataMax,
    `axis ${week.min}…${week.max} vs data ${week.dataMin}…${week.dataMax}`)
  check('the 7 day view leaves room below the coldest point', week.dataMin - week.min >= 2 && week.dataMin - week.min <= 4.01,
    `${week.dataMin - week.min} degrees`)
  check('the 7 day view leaves room above the warmest point', week.max - week.dataMax >= 3 && week.max - week.dataMax <= 4.01,
    `${week.max - week.dataMax} degrees`)

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  process.exitCode = failed.length ? 1 : 0
} catch (err) {
  console.error('the probe failed:', err?.stack || err)
  process.exitCode = 1
}
