/**
 * The four fixes of this round:
 *   1. the pomodoro phase can be switched by hand (专注 ↔ 休息)
 *   2. the note editor's right-click menu: copy the image / copy the text /
 *      clear the note
 *   3. the minimal card floats above the other apps
 *
 * Run it with:  npm run test:notes
 */
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.argv[2] || 9970)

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

const profile = path.join('/tmp', 'notes-test-profile')
rmSync(profile, { recursive: true, force: true })
mkdirSync(profile, { recursive: true })
const app = spawn(path.join(ROOT, 'node_modules/.bin/electron'), [
  ROOT, `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, '--mute-audio'
], { cwd: ROOT, stdio: 'ignore', detached: true, env: { ...process.env, TODOMENU_DEMO: '1', TODOMENU_KEEP: '1', TODOMENU_TEST: '1' } })
app.unref()

const listTargets = async () => (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).filter((t) => t.type === 'page')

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
  await pause(900)

  /* ---- 1. the pomodoro phase switches by hand ------------------------- */
  const before = await evaluate(main, 'window.__todoDebug.state.pomodoro.mode')
  const after = await evaluate(main, '(async () => { await window.api.pomodoro.switchMode(); return window.__todoDebug.state.pomodoro.mode })()')
  check('the phase switches by hand', before === 'work' && after === 'break', `${before} → ${after}`)

  const back = await evaluate(main, '(async () => { await window.api.pomodoro.switchMode(); return window.__todoDebug.state.pomodoro.mode })()')
  check('and back again', back === 'work', `${after} → ${back}`)

  // the button on the card
  await evaluate(main, 'window.__todoDebug.startFocus()')
  await pause(1800)
  const cardTarget = (await listTargets()).find((t) => /focus\.html/.test(t.url))
  const card = await connect(cardTarget.webSocketDebuggerUrl)
  const chip = await evaluate(card, `(() => {
    const b = document.querySelector('.mode-chip');
    return { tag: b?.tagName, label: b?.textContent?.trim() };
  })()`)
  check('the mode chip is a button on the card', chip.tag === 'BUTTON', `${chip.tag} "${chip.label}"`)
  const clicked = await evaluate(card, `(async () => {
    const b = document.querySelector('.mode-chip');
    const before = document.querySelector('.mode-chip').textContent.trim();
    b.click();
    await new Promise((r) => setTimeout(r, 600));
    return { before, after: document.querySelector('.mode-chip').textContent.trim() };
  })()`)
  check('clicking it switches the phase', clicked.before !== clicked.after, `${clicked.before} → ${clicked.after}`)
  await evaluate(main, 'window.api.focus.close(); 1', false)
  await pause(900)

  /* ---- 2. the note editor's right-click menu ------------------------- */
  // a note of our own — the demo seed only covers the todos
  await evaluate(main, `(async () => {
    const n = await window.api.notes.create({ title: '测试便签', content: '<p>内容</p>', color: 'yellow' });
    window.__todoDebug.switchMode('note');
    await new Promise((r) => setTimeout(r, 600));
    window.__todoDebug.state.selectedNoteId = n.id;
    return n.id;
  })()`)
  await pause(1400)
  console.log('the note state:', JSON.stringify(await evaluate(main, `(() => ({
    mode: window.__todoDebug.state.mode,
    notes: window.__todoDebug.state.notes.length,
    selected: window.__todoDebug.state.selectedNoteId,
    editors: document.querySelectorAll('.nd-content').length,
    detail: !!document.querySelector('.detail-col')
  }))()`)))

  const menuOn = async (target) => evaluate(main, `(() => {
    const ed = document.querySelector('.nd-content');
    if (!ed) return { missing: true };
    ed.innerHTML = ${JSON.stringify(target)};
    const r = ed.getBoundingClientRect();
    // the right click lands on the picture itself (that is what the browser
    // does — the event target is the element under the cursor)
    const hit = ed.querySelector('img') || ed;
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 20 });
    hit.dispatchEvent(ev);
    return { defaultPrevented: ev.defaultPrevented };
  })()`)

  const onImage = await menuOn('<p>文字</p><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" />')
  await pause(400)
  const imageItems = await evaluate(main, `(() => {
    const menu = document.querySelector('.note-menu');
    return { open: !!menu, items: [...(menu?.querySelectorAll('.pop-item') || [])].map((b) => b.textContent.trim()) };
  })()`)
  check('right-clicking an image opens the menu', imageItems.open === true, JSON.stringify(imageItems.items))
  check('the image menu offers to copy the picture', imageItems.items.some((x) => x.includes('图片')), JSON.stringify(imageItems.items))

  // click "copy the image" → the clipboard must carry an image
  const copied = await evaluate(main, `(async () => {
    const item = [...document.querySelectorAll('.note-menu .pop-item')].find((b) => b.textContent.includes('图片'));
    if (!item) return 'no item';
    item.click();
    await new Promise((r) => setTimeout(r, 700));
    return 'clicked';
  })()`)
  const clip = await evaluate(main, 'window.api.focus.testClipboard()')
  check('the copy action ran', copied === 'clicked', String(copied))
  check('the clipboard carries the picture', !!clip.imageSize, JSON.stringify(clip.imageSize))

  // right-clicking a text selection
  await evaluate(main, `(() => {
    const ed = document.querySelector('.nd-content');
    ed.innerHTML = '<p>要复制的文字</p>';
    const p = ed.querySelector('p');
    const range = document.createRange();
    range.selectNodeContents(p);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const r = ed.getBoundingClientRect();
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 20 });
    ed.dispatchEvent(ev);
    return 1;
  })()`)
  await pause(400)
  const textItems = await evaluate(main, `(() => {
    const menu = document.querySelector('.note-menu');
    return { open: !!menu, items: [...(menu?.querySelectorAll('.pop-item') || [])].map((b) => b.textContent.trim()) };
  })()`)
  check('right-clicking a selection offers to copy', textItems.open && textItems.items.some((x) => x.includes('复制')), JSON.stringify(textItems.items))
  // and the copy really copies the selected text
  await evaluate(main, `(() => {
    const item = [...document.querySelectorAll('.note-menu .pop-item')].find((b) => b.textContent.includes('复制'));
    if (item) item.click();
    return 1;
  })()`)
  await pause(700)
  const clipText = await evaluate(main, 'window.api.focus.testClipboard()')
  check('the clipboard carries the selected text', String(clipText.text).includes('要复制的文字'), JSON.stringify(clipText.text))

  // right-clicking the empty space → clear the content (with a confirmation)
  await evaluate(main, `(() => {
    const ed = document.querySelector('.nd-content');
    ed.innerHTML = '<p>要清空的内容</p>';
    const r = ed.getBoundingClientRect();
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 20 });
    ed.dispatchEvent(ev);
    return 1;
  })()`)
  await pause(400)
  const emptyItems = await evaluate(main, `(() => {
    const menu = document.querySelector('.note-menu');
    return { open: !!menu, items: [...(menu?.querySelectorAll('.pop-item') || [])].map((b) => b.textContent.trim()), danger: !!document.querySelector('.note-menu .pop-item.danger') };
  })()`)
  check('the empty space offers to clear the note', emptyItems.items.some((x) => x.includes('清空')), JSON.stringify(emptyItems.items))
  check('the clear entry is marked as dangerous', emptyItems.danger === true)

  // the confirmation
  const asked = await evaluate(main, `(async () => {
    const item = [...document.querySelectorAll('.note-menu .pop-item')].find((b) => b.textContent.includes('清空'));
    item.click();
    await new Promise((r) => setTimeout(r, 500));
    const dialog = document.querySelector('.dlg, .dialog, [class*="dialog"]');
    return { dialog: !!dialog, text: document.body.innerText.slice(0, 400) };
  })()`)
  check('the clear asks for a confirmation first', asked.dialog === true, asked.text.replace(/\n/g, ' ').slice(0, 120))
  const notCleared = await evaluate(main, `(() => {
    const ed = document.querySelector('.nd-content');
    return ed?.innerHTML?.trim() || '';
  })()`)
  check('nothing was cleared before the confirmation', notCleared.includes('要清空的内容'), notCleared.slice(0, 40))

  /* ---- 2b. the same menu inside the sticky note popup ------------------ */
  // the confirmation dialog of the clear action is still open — close it, its
  // backdrop would sit over everything (and over the menu)
  await evaluate(main, 'window.__todoDebug.state.dialog = null')
  await pause(400)
  await evaluate(main, `(async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const n = await window.api.notes.create({ title: '弹窗便签', content: '<p>一段文字</p><img src="' + png + '" style="max-width:100%;border-radius:8px;" />', color: 'yellow' });
    window.__todoDebug.state.notePopupId = n.id;
    await new Promise((r) => setTimeout(r, 800));
    return 1;
  })()`)
  // the popup loads the note asynchronously — wait for its content
  for (let i = 0; i < 40; i++) {
    if (await evaluate(main, '!!document.querySelector(\'\.sp-content img\')')) break
    await pause(250)
  }
  const popupOpen = await evaluate(main, '!!document.querySelector(\'\.sp-content\')')
  check('the sticky note popup is open', popupOpen === true)
  // put a picture into the popup's editor (the note itself carries no image)
  await evaluate(main, `(() => {
    const ed = document.querySelector('.sp-content');
    ed.innerHTML = '<p>一段文字</p><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" style="max-width:100%;border-radius:8px;" />';
    return 1;
  })()`)
  await pause(400)

  // right-click the picture inside the popup
  await evaluate(main, `(() => {
    const ed = document.querySelector('.sp-content');
    const img = ed.querySelector('img');
    const r = img.getBoundingClientRect();
    img.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }));
    return 1;
  })()`)
  await pause(500)
  const popupMenu = await evaluate(main, `(() => {
    const m = document.querySelector('.note-menu');
    if (!m) return { open: false };
    const r = m.getBoundingClientRect();
    const backdrop = document.querySelector('.ctx-backdrop');
    const popup = document.querySelector('.sticky-pop');
    const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return {
      open: true,
      items: [...m.querySelectorAll('.pop-item')].map((b) => b.textContent.trim()),
      z: backdrop ? getComputedStyle(backdrop).zIndex : null,
      popupZ: popup ? getComputedStyle(popup).zIndex : null,
      onTop: !!el?.closest('.note-menu'),
      atPoint: el ? (el.className || el.tagName) : null,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      menuParent: m.parentElement?.className
    };
  })()`)
  check('the popup opens its own right-click menu', popupMenu.open === true, JSON.stringify(popupMenu.items))
  check('the popup menu offers to copy the picture', (popupMenu.items || []).some((x) => x.includes('图片')), JSON.stringify(popupMenu.items))
  check('the popup menu is not hidden behind the note window',
    Number(popupMenu.z) > Number(popupMenu.popupZ) && popupMenu.onTop === true,
    JSON.stringify(popupMenu))

  // and the empty space of the popup offers to clear the note
  await evaluate(main, `(() => {
    document.querySelector('.ctx-backdrop')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const ed = document.querySelector('.sp-content');
    const r = ed.getBoundingClientRect();
    ed.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 }));
    return 1;
  })()`)
  await pause(500)
  const popupClear = await evaluate(main, `(() => {
    const m = document.querySelector('.note-menu');
    return { open: !!m, items: [...(m?.querySelectorAll('.pop-item') || [])].map((b) => b.textContent.trim()) };
  })()`)
  check('the popup offers to clear the note too', popupClear.items.some((x) => x.includes('清空')), JSON.stringify(popupClear.items))

  await evaluate(main, 'window.__todoDebug.state.notePopupId = null')
  await pause(400)

  /* ---- 3. the sounds ------------------------------------------------- */
  await evaluate(main, 'window.__todoDebug.state.settingsOpen = true')
  await pause(700)
  await evaluate(main, `(() => {
    const tb = [...document.querySelectorAll('.side-tab')].find((x) => (x.textContent || '').includes('提示音'));
    if (tb) tb.click();
    return 1;
  })()`)
  await pause(700)
  const soundPage = await evaluate(main, `(() => ({
    switchOn: !!document.querySelector('.settings-body .switch'),
    groups: [...document.querySelectorAll('.settings-body .seg')].map((g) => [...g.querySelectorAll('.seg-btn')].map((b) => b.textContent.trim())),
    previews: document.querySelectorAll('.settings-body .icon-btn').length
  }))()`)
  check('the sounds page has a switch', soundPage.switchOn === true)
  check('both phases can get their own sound', soundPage.groups.length === 2 && soundPage.groups[0].length === 3,
    JSON.stringify(soundPage.groups))
  check('every choice can be previewed', soundPage.previews === 2, `${soundPage.previews} preview buttons`)

  // the choice is remembered
  const stored = await evaluate(main, `(async () => {
    const btn = [...document.querySelectorAll('.settings-body .seg')][0].querySelectorAll('.seg-btn')[1];
    btn.click();
    await new Promise((r) => setTimeout(r, 600));
    return window.api.settings.get('pomoSoundWork');
  })()`)
  check('the chosen sound is stored', stored === 'chime', String(stored))

  // the phase end reaches the renderer (and the sound plays)
  const phaseEnd = await evaluate(main, `(async () => {
    const seen = [];
    const off = window.api.onPomodoroPhaseEnd((p) => seen.push(p.mode));
    await window.api.focus.testPhaseEnd('break');
    await new Promise((r) => setTimeout(r, 700));
    off();
    return { seen, sound: await window.__todoDebug.soundState() };
  })()`)
  check('the phase end reaches the renderer', phaseEnd.seen.includes('break'), JSON.stringify(phaseEnd.seen))
  check('the audio is ready to play', phaseEnd.sound?.state === 'running', JSON.stringify(phaseEnd.sound))
  await evaluate(main, 'window.__todoDebug.state.settingsOpen = false')

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  process.exitCode = failed.length ? 1 : 0
} catch (err) {
  console.error('the probe failed:', err?.stack || err)
  process.exitCode = 1
}
