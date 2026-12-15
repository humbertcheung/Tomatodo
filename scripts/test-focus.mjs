/**
 * The pomodoro minimal mode — does it behave?
 *
 *   1. the card is a window of its own, locked to 320×140
 *   2. the main window keeps its size (the old bug: the normal UI ended up
 *      squeezed into a narrow window)
 *   3. the default is NO coexisting → the card owns the screen, and a
 *      main-window action closes the card first
 *   4. coexisting allowed → both live side by side, a main-window action
 *      raises the main window and the card stays
 */
/**
 * The pomodoro minimal mode — a window of its own, locked to 320×140.
 *
 * Run it with:  npm run test:focus
 * It starts the app on a throwaway profile, drives it over CDP and checks
 * the window behaviour (the size lock, the coexist rule, the fact that the
 * main window never changes its size any more).
 */
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.argv[2] || 9940)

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
      },
      close: () => ws.close()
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

const profile = path.join('/tmp', 'focus-test-profile')
rmSync(profile, { recursive: true, force: true })
mkdirSync(profile, { recursive: true })
const app = spawn(path.join(ROOT, 'node_modules/.bin/electron'), [
  ROOT, `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, '--mute-audio'
], { cwd: ROOT, stdio: 'ignore', detached: true, env: { ...process.env, TODOMENU_DEMO: '1', TODOMENU_KEEP: '1', TODOMENU_TEST: '1' } })
app.unref()

const listTargets = async () => (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).filter((t) => t.type === 'page')
const cardTarget = async () => {
  const ts = await listTargets()
  const t = ts.find((x) => /focus\.html/.test(x.url))
  return t ? await connect(t.webSocketDebuggerUrl) : null
}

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
  await pause(800)

  const before = await evaluate(main, '({ w: window.innerWidth, h: window.innerHeight })')
  console.log('the main window before:', JSON.stringify(before))

  /* --- the default: the minimal mode owns the screen --------------------- */
  const st0 = await evaluate(main, 'window.api.focus.state()')
  check('coexisting is off by default', st0.coexist === false)

  await evaluate(main, 'window.__todoDebug.startFocus()')
  await pause(1800)

  const targets = await listTargets()
  check('the minimal mode is a window of its own', targets.length === 2, `${targets.length} page targets`)

  const state1 = await evaluate(main, 'window.api.focus.state()')
  console.log('the window state:', JSON.stringify(state1))
  check('the card is 320×140', state1.focus?.width === 320 && state1.focus?.height === 140,
    `${state1.focus?.width}×${state1.focus?.height}`)
  check('the card cannot be resized', state1.focus?.resizable === false)
  check('the card size is locked (min = max)',
    state1.focus?.minWidth === 320 && state1.focus?.maxWidth === 320 &&
    state1.focus?.minHeight === 140 && state1.focus?.maxHeight === 140,
    `min ${state1.focus?.minWidth}×${state1.focus?.minHeight} / max ${state1.focus?.maxWidth}×${state1.focus?.maxHeight}`)
  check('without coexisting the main window steps aside', state1.main?.visible === false,
    `main visible ${state1.main?.visible}`)

  /* --- the main window kept its size (the old bug) ----------------------- */
  const after = await evaluate(main, '({ w: window.innerWidth, h: window.innerHeight })')
  check('the main window kept its size', after.w === before.w && after.h === before.h,
    `${before.w}×${before.h} → ${after.w}×${after.h}`)

  /* --- the card carries nothing but the pomodoro ------------------------- */
  const card = await cardTarget()
  const inCard = await evaluate(card, `(() => ({
    compact: !!document.querySelector('.compact'),
    clock: document.querySelector('.tomato-clock')?.textContent?.trim(),
    hasSidebar: !!document.querySelector('.sidebar'),
    hasTopbar: !!document.querySelector('.topbar'),
    hasSearch: !!document.querySelector('.search-overlay'),
    controls: [...document.querySelectorAll('.ctrl-row .ctrl')].length
  }))()`)
  console.log('the card carries:', JSON.stringify(inCard))
  check('the card shows the pomodoro', inCard.compact === true && !!inCard.clock, `clock ${inCard.clock}`)
  check('the card carries no main-window surface', !inCard.hasSidebar && !inCard.hasTopbar && !inCard.hasSearch)
  check('the card has the three pomodoro controls', inCard.controls === 3, `${inCard.controls} controls`)

  /* --- a main-window action closes the card first ------------------------ */
  await evaluate(main, 'window.api.pomodoro.pause()')
  await evaluate(main, 'window.api.focus.testCommand("search")')
  await pause(1500)
  const state2 = await evaluate(main, 'window.api.focus.state()')
  console.log('the window state after the action:', JSON.stringify(state2))
  check('the card was closed first', state2.focus === null || state2.focus?.visible === false)
  check('the main window is back', state2.main?.visible === true && state2.main?.focused === true)
  check('the main-window action ran', await evaluate(main, 'window.__todoDebug.state.searchOpen') === true)
  await evaluate(main, 'window.__todoDebug.state.searchOpen = false')

  /* --- the card closed by hand brings the main window back --------------- */
  await evaluate(main, 'window.api.focus.open()')
  await pause(1200)
  const card2 = await cardTarget()
  // the X button: the card closes ITSELF — the reply never arrives (the
  // renderer goes away with the window), so do not wait for it
  await evaluate(card2, 'window.api.focus.close(); 1', false)
  await pause(1500)
  const state3 = await evaluate(main, 'window.api.focus.state()')
  check('the card closed by hand', state3.focus === null || state3.focus?.visible === false)
  check('the main window is unharmed', state3.main?.visible === true && state3.main?.width === 932)

  /* --- coexisting allowed: both live side by side ------------------------ */
  await evaluate(main, 'window.api.settings.set("focusCoexist", true)')
  await pause(600)
  await evaluate(main, 'window.api.focus.open()')
  await pause(1200)
  const state4 = await evaluate(main, 'window.api.focus.state()')
  check('with coexisting the main window stays', state4.main?.visible === true && state4.focus?.visible === true)

  await evaluate(main, 'window.api.pomodoro.pause()')
  await evaluate(main, 'window.api.focus.testCommand("search")')
  await pause(1200)
  const state5 = await evaluate(main, 'window.api.focus.state()')
  check('the main window came to the front', state5.main?.focused === true)
  check('the card stayed open (coexisting)', state5.focus?.visible === true)
  check('the main-window action ran', await evaluate(main, 'window.__todoDebug.state.searchOpen') === true)
  await evaluate(main, 'window.__todoDebug.state.searchOpen = false')

  /* --- back to the default ----------------------------------------------- */
  await evaluate(main, 'window.api.settings.set("focusCoexist", false)')
  await pause(600)
  const state6 = await evaluate(main, 'window.api.focus.state()')
  check('coexisting can be turned back off', state6.coexist === false)

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  process.exitCode = failed.length ? 1 : 0
} catch (err) {
  console.error('the probe failed:', err?.stack || err)
  process.exitCode = 1
}
