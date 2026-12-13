/**
 * The markdown rules of the note editors under REAL key events.
 *
 * The offline test (scripts/test-markdown.mjs) checks the saved markup; this
 * one drives the built app the way a keyboard does — one key event per
 * character, with the editing commands a real Cocoa key press carries
 * (Enter splits the line, Tab indents). Synthetic key events without those
 * commands are not the same thing: the editing engine swallows them, and a
 * rule that looks fine in a probe can still be broken for a person typing.
 *
 *   npm run build && node scripts/test-markdown-live.mjs
 *
 * The app runs on a throwaway profile (never the user's own) and quits at the
 * end.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const PORT = 9400 + (process.pid % 300)
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ok   ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

if (!existsSync(path.join(root, 'out/renderer/index.html'))) {
  console.error('the app is not built — run `npm run build` first')
  process.exit(2)
}

/* ------------------------------------------------------------------ */
/* the driver                                                          */
/* ------------------------------------------------------------------ */

/** the characters of the US layout: [DOM code, mac virtual key, shift] */
const ROWS = {
  Backquote: ['`', 50, '~'], Digit1: ['1', 18, '!'], Digit2: ['2', 19, '@'], Digit3: ['3', 20, '#'],
  Digit4: ['4', 21, '$'], Digit5: ['5', 23, '%'], Digit6: ['6', 22, '^'], Digit7: ['7', 26, '&'],
  Digit8: ['8', 28, '*'], Digit9: ['9', 25, '('], Digit0: ['0', 29, ')'], Minus: ['-', 27, '_'],
  Equal: ['=', 24, '+'], BracketLeft: ['[', 33, '{'], BracketRight: [']', 30, '}'],
  Backslash: ['\\', 42, '|'], Semicolon: [';', 41, ':'], Quote: ["'", 39, '"'], Comma: [',', 43, '<'],
  Period: ['.', 47, '>'], Slash: ['/', 44, '?']
}
const KEYS = {}
for (const [code, [low, mac, high]] of Object.entries(ROWS)) {
  KEYS[low] = { code, mac, vk: mac + 48, key: low, shift: false }
  KEYS[high] = { code, mac, vk: mac + 48, key: high, shift: true }
}
for (let i = 0; i < 26; i++) {
  const low = String.fromCharCode(97 + i)
  KEYS[low] = { code: 'Key' + low.toUpperCase(), mac: i, vk: low.toUpperCase().charCodeAt(0), key: low, shift: false }
  KEYS[low.toUpperCase()] = { code: 'Key' + low.toUpperCase(), mac: i, vk: low.toUpperCase().charCodeAt(0), key: low.toUpperCase(), shift: true }
}
KEYS[' '] = { code: 'Space', mac: 49, vk: 32, key: ' ' }
KEYS.Space = KEYS[' ']
Object.assign(KEYS, {
  Enter: { code: 'Enter', mac: 36, vk: 13, key: 'Enter', text: '\r', commands: ['insertNewline'] },
  Tab: { code: 'Tab', mac: 48, vk: 9, key: 'Tab', text: '\t', commands: ['insertTab'] }
})

const app = spawn(
  path.join(root, 'node_modules/.bin/electron'),
  [root, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'tomatodo-md-'))}`, `--remote-debugging-port=${PORT}`, '--mute-audio'],
  { cwd: root, stdio: 'ignore' }
)

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
let ws = null
let nextId = 1
const pending = new Map()
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = nextId++
  pending.set(id, (msg) => (msg.error ? rej(new Error(method + ': ' + msg.error.message)) : res(msg.result)))
  ws.send(JSON.stringify({ id, method, params }))
})
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error('page: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
  return r.result.value
}

async function connect() {
  for (let i = 0; i < 40; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
      const page = targets.find((t) => t.type === 'page')
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
        ws.onmessage = (ev) => {
          const msg = JSON.parse(ev.data)
          if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
        }
        return true
      }
    } catch { /* not up yet */ }
    await pause(500)
  }
  return false
}

/** a key press, the way a keyboard sends it */
async function press(name) {
  const k = KEYS[name]
  if (!k) {
    // a character outside the US layout: an input method commits it
    await send('Input.insertText', { text: name })
    await pause(40)
    return
  }
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.mac, modifiers: k.shift ? 8 : 0 }
  const text = k.text ?? (k.key.length === 1 ? k.key : '')
  if (text) await send('Input.dispatchKeyEvent', { type: 'keyDown', text, unmodifiedText: text, ...base, ...(k.commands ? { commands: k.commands } : {}) })
  else await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base, ...(k.commands ? { commands: k.commands } : {}) })
  await pause(14)
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  await pause(22)
}
const type = async (text) => { for (const ch of text) await press(ch) }

const editor = '[contenteditable]'
const clear = async () => {
  await evaluate(`(() => { const ed = document.querySelector('${editor}'); ed.innerHTML = ''; ed.focus();
    const s = getSelection(); s.selectAllChildren(ed); s.collapseToEnd(); return 1 })()`)
  await pause(60)
}
const html = async () => evaluate(`document.querySelector('${editor}').innerHTML`)

/** paste into the editor — a clipboard with only text/plain */
async function paste(text, html = '') {
  await evaluate(`(() => {
    const ed = document.querySelector('${editor}');
    ed.focus();
    const dt = new DataTransfer();
    dt.setData('text/plain', ${JSON.stringify(text)});
    ${html ? "dt.setData('text/html', " + JSON.stringify(html) + ");" : ''}
    ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    return 1
  })()`)
  await pause(700)
}

/** what an input method does: mark a composition, then commit it */
async function commit(text) {
  let marked = ''
  for (const ch of text) {
    marked += ch
    await send('Input.imeSetComposition', { text: marked, selectionStart: marked.length, selectionEnd: marked.length })
  }
  await pause(30)
  await send('Input.insertText', { text })
  await pause(40)
}

/** the rules under test: what the line has to look like afterwards */
const CASES = [
  { name: 'a heading', keys: '# ', want: /^<h1><br><\/h1>/ },
  { name: 'a second-level heading', keys: '## ', want: /^<h2><br><\/h2>/ },
  { name: 'a bullet list', keys: '- ', want: /^<ul><li><br><\/li><\/ul>/ },
  { name: 'an ordered list', keys: '1. ', want: /^<ol><li><br><\/li><\/ol>/ },
  { name: 'a quote', keys: '> ', want: /^<blockquote><br><\/blockquote>/ },
  { name: 'a code block', keys: '``` ', want: /^<pre><br><\/pre>/ },
  { name: 'a horizontal rule', keys: '--- ', want: /^<hr>/ },
  { name: 'bold', keys: '**b**', want: /^<b>b<\/b>/ },
  { name: 'italic', keys: '*i*', want: /^<i>i<\/i>/ },
  { name: 'strike-through', keys: '~~s~~', want: /^<s[^>]*>s<\/s>/ },
  { name: 'inline code', keys: '`c`', want: /^<code>c<\/code>/ },
  { name: 'a highlight', keys: '==m==', want: /^<mark[^>]*>m<\/mark>/ },
  { name: 'a link', keys: '[l](https://example.com/a)', want: /^<a href="https:\/\/example\.com\/a">l<\/a>/ },
  { name: 'a formula', keys: '$x+y$', want: /class="math-tex" data-tex="x\+y"/ }
]

/* ------------------------------------------------------------------ */

try {
  if (!await connect()) {
    console.error('the app did not come up')
    process.exit(2)
  }
  // the app needs its store; the note editor lives in the note mode
  for (let i = 0; i < 60; i++) {
    if (await evaluate('!!(window.__todoDebug && window.__todoDebug.state && window.__todoDebug.state.ready)')) break
    await pause(200)
  }
  await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    window.__todoDebug.switchMode('note');
    await wait(400);
    document.querySelector('.new-note-btn').click();
    return 1
  })()`)
  // the editor appears with the note — wait for it (the store may still be
  // loading when the window shows up)
  for (let i = 0; i < 30; i++) {
    if (await evaluate(`!!document.querySelector('${editor}')`)) break
    await pause(200)
  }
  await pause(300)
  console.log('markdown under real key events')

  for (const c of CASES) {
    await clear()
    await type(c.keys)
    const h = await html()
    check(c.name, c.want.test(h), h.slice(0, 90))
  }

  // a task item: the brackets turn the empty item into a task
  await clear()
  await type('- [ ] ')
  let h = await html()
  check('a task item', /<li><span class="md-task"[^>]*><input type="checkbox"[^>]*><\/span><br><\/li>/.test(h), h.slice(0, 120))
  await type('buy milk')
  h = await html()
  check('the text of a task', />buy milk<\/li>/.test(h), h.slice(0, 120))
  await press('Enter')
  await type('walk')
  h = await html()
  check('the next item is a task too', (h.match(/md-task/g) || []).length === 2, h.slice(0, 160))
  await press('Enter')
  await press('Enter')
  h = await html()
  check('an empty task item is left', /<\/ul><div><br><\/div>/.test(h), h.slice(0, 200))

  // a price is no formula, a word with an underscore is no italic
  await clear()
  await type('$5 and $10, ')
  h = await html()
  check('a price stays text', !h.includes('math-tex'), h.slice(0, 120))
  await clear()
  await type('snake_case_name ')
  h = await html()
  check('snake_case stays text', !h.includes('<i>'), h.slice(0, 120))

  // an input method: the text it commits ends a construct in front of it
  await clear()
  await type('_')
  await commit('斜体')
  await type('_')
  h = await html()
  check('an input method ends an italic', /<i>斜体<\/i>/.test(h), h.slice(0, 120))

  // a run that arrives in one go (a typing tool, an input method)
  await clear()
  await evaluate(`(() => { const ed = document.querySelector('${editor}'); ed.focus();
    const s = getSelection(); s.selectAllChildren(ed); s.collapseToEnd(); return 1 })()`)
  await send('Input.insertText', { text: '- [ ] ' })
  await pause(120)
  h = await html()
  check('a whole run becomes a task item', /md-task/.test(h), h.slice(0, 120))
  await type('typed behind the checkbox')
  h = await html()
  check('the text lands in the task item', />typed behind the checkbox<\/li>/.test(h), h.slice(0, 160))

  // ⌘Z brings the markdown back
  await clear()
  await type('- ')
  await evaluate('document.execCommand("undo")')
  await pause(80)
  h = await html()
  check('⌘Z brings the marker back', h.trim() === '-', h.slice(0, 60))
  await clear()
  await type('**b**')
  await evaluate('document.execCommand("undo")')
  await pause(80)
  h = await html()
  check('⌘Z brings the bold back', h.includes('**b**'), h.slice(0, 60))

  // the text behind a formula does not land inside it
  await clear()
  await type('$x+y$')
  await type('z')
  h = await html()
  check('the text behind a formula stays outside', /<\/span>.*z/.test(h) && !/katex[^>]*>z/.test(h), h.slice(0, 140))

  // a code block is ONE block — its lines are joined with a line break
  await clear()
  await type('```')
  await press('Space')
  await type('let a = 1')
  await press('Enter')
  await type('b')
  await press('Tab')
  await type('2')
  h = await html()
  check('a code block is one block', (h.match(/<pre/g) || []).length === 1, h.slice(0, 160))
  // the zero-width space behind the break carries the caret — it never
  // reaches the saved note
  check('its lines are joined with a break', /<pre>let a = 1<br>[\u200B]*b {4}2<\/pre>/.test(h), JSON.stringify(h.slice(0, 160)))
  // an empty line leaves the code block
  await press('Enter')
  await press('Enter')
  h = await html()
  check('an empty line leaves the code block', /<\/pre><div>/.test(h), JSON.stringify(h.slice(0, 200)))

  // a display formula
  await clear()
  await type('$$x+y$$')
  h = await html()
  check('a display formula', /data-display="block"/.test(h), h.slice(0, 120))

  // a price in dollars stays text
  await clear()
  await type('$5$')
  h = await html()
  check('a number in dollars stays text', !h.includes('math-tex'), h.slice(0, 80))

  // the spellings of a formula: one `$`, two `$$`, a block of its own lines,
  // and the LaTeX brackets — all of them are formulas
  const VARIANTS = [
    { name: 'one dollar', text: 'a $x+y$ b', want: 'x+y', display: false },
    { name: 'two dollars', text: 'a $$x+y$$ b', want: 'x+y', display: true },
    { name: 'a block of its own lines', text: '$$\nx+y\n$$', want: 'x+y', display: true }
  ]
  for (const v of VARIANTS) {
    await clear()
    await paste(v.text)
    h = await html()
    check(`a pasted formula with ${v.name}`, h.includes(`data-tex="${v.want}"`), JSON.stringify(h.slice(0, 160)))
    if (v.display) check(`  … it is a block`, /data-display="block"/.test(h), JSON.stringify(h.slice(0, 160)))
  }

  // a pasted markdown block becomes rich text — the content a user copies
  // from a chat or a document (bold, formulas, a list)
  await clear()
  await paste([
    '等差数列求和：',
    '$$S_n=\\frac{n(a_1+a_n)}{2}$$',
    '这里：$n=100,\\ a_1=1,\\ a_n=100$',
    '$$S_{100}=\\frac{100\\times(1+100)}{2}=5050$$',
    '一句话记：**（首项＋末项）×项数 ÷ 2**。'
  ].join('\n'))
  h = await html()
  check('a pasted bold becomes bold', /<b[^>]*>（首项＋末项）×项数 ÷ 2<\/b>/.test(h), JSON.stringify(h.slice(0, 200)))
  check('a pasted display formula becomes a formula', /data-display="block"/.test(h) && h.includes('data-tex="S_n='), JSON.stringify(h.slice(0, 200)))
  check('a pasted inline formula becomes a formula', h.includes('data-tex="n=100'), JSON.stringify(h.slice(0, 200)))
  check('the pasted markdown leaves no raw syntax', !h.includes('**') && !h.includes('$$'), JSON.stringify(h.slice(0, 200)))
  // a pasted list becomes a list
  await clear()
  await paste('- 第一项\n- 第二项\n\n1. 第一\n2. 第二')
  h = await html()
  check('a pasted list becomes a list', /<ul>|<ol>/.test(h) && !h.includes('- 第一项'), JSON.stringify(h.slice(0, 200)))

  // a clipboard from a browser: it carries the page's HTML AND the markdown
  // source (a code block of a chat, a document, a web page) — the markdown
  // wins, otherwise the source of the formulas would stay as it is
  await clear()
  await paste('等差数列求和：\n$$S_n=\\frac{n(a_1+a_n)}{2}$$', '<pre>等差数列求和：\n$$S_n=\\frac{n(a_1+a_n)}{2}$$</pre>')
  h = await html()
  check('markdown wins over the HTML of the clipboard', /math-tex/.test(h) && !h.includes('$$'), JSON.stringify(h.slice(0, 200)))
  // ordinary rich text keeps its formatting
  await clear()
  await paste('hello world', '<b>hello</b> world')
  h = await html()
  check('rich text keeps its formatting', /<b>hello<\/b>/.test(h), JSON.stringify(h.slice(0, 200)))

  // the preview of a note (the list in the sidebar, the card in the wall)
  // shows the formula — not its source
  await clear()
  await paste('等差数列求和：\n$$S_n=\\frac{n(a_1+a_n)}{2}$$')
  // the note is saved after a moment, then the list and the card show it
  for (let i = 0; i < 30; i++) {
    const ready = await evaluate(`(() => { const c = document.querySelector('.nc-snippet'); return !!(c && c.innerHTML.includes('katex')) })()`)
    if (ready) break
    await pause(200)
  }
  const preview = await evaluate(`(() => {
    const card = document.querySelector('.nc-snippet');
    const list = document.querySelector('.sn-snippet');
    return JSON.stringify({
      cardHtml: card ? card.innerHTML.slice(0, 200) : '',
      cardText: card ? card.textContent.slice(0, 60) : '',
      listHtml: list ? list.innerHTML.slice(0, 200) : '',
      listText: list ? list.textContent.slice(0, 60) : ''
    })
  })()`)
  const pv = JSON.parse(preview)
  check('the card preview renders the formula', pv.cardHtml.includes('katex'), preview)
  check('the card preview has no raw source', !pv.cardText.includes('frac'), preview)
  check('the list preview renders the formula', pv.listHtml.includes('katex'), preview)
  check('the list preview has no raw source', !pv.listText.includes('frac'), preview)
} catch (e) {
  failed++
  console.error('  FAIL the run stopped —', e.message)
} finally {
  try { ws?.close() } catch { /* ignore */ }
  app.kill('SIGTERM')
  await pause(400)
  try { app.kill('SIGKILL') } catch { /* ignore */ }
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed')
process.exit(failed ? 1 : 0)
