/**
 * Markdown input rules for the note editors (the side panel and the sticky
 * popup).
 *
 * A note stays rich text — markdown is only another way of typing it. A rule
 * fires the moment a construct is complete, as if the matching button had
 * been pressed:
 *
 *   block — typed at the start of a line, then Space or Enter
 *     #  ##  ### …        heading
 *     -  *  +             bullet list         1.  1)  1。  ordered list
 *     - [ ]  - [x]        task item           >   》    quote
 *     ```                 code block          --- *** ___  horizontal rule
 *     $$                  a display formula (opens the formula editor)
 *   (the Chinese punctuation of an input method works too: 【 】 for [ ])
 *
 *   inline — fires when the closing delimiter is typed
 *     **b**  __b__        bold                *i*  _i_   italic
 *     ~~s~~               strike-through      `c`       code
 *     ==h==               highlight           [t](url)  link
 *     $x^2$  $$x^2$$      formula (inline / display)
 *
 * Every conversion is one `document.execCommand`, so ⌘Z takes it back to the
 * markdown source it came from.
 *
 * Two helpers never reach the saved note (cleanMarkdownHtml strips them):
 *   - a zero-width space right behind an inline result. Blink puts a caret
 *     at the end of a styled run into its last text node, so whatever is
 *     typed next would inherit the style (behind a formula, which is not
 *     editable, the caret cannot even be placed) — the helper carries it.
 *   - a backslash escapes a delimiter: `\*` is a literal asterisk.
 *
 * Underscore and dollar delimiters wait for the character AFTER the closing
 * one, like CommonMark does, so `snake_case_name` never turns italic and
 * `$5 and $10` never becomes a formula. When the line simply ends there,
 * commitInline() finishes them (Enter, or leaving the editor).
 */
import { createMathElement, ZWSP } from './math'
import { flattenWrappers } from './flatten-html'

/** the elements a line of text can live in */
const BLOCK_TAGS = new Set([
  'DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'PRE', 'UL', 'OL',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'HR', 'SECTION', 'ARTICLE'
])
/** the helpers whose text is not part of the line */
const ATOMS = '.md-task, .math-tex'
/** a character that keeps a delimiter from being an opening one */
const WORD = /[A-Za-z0-9_]/
/** a formula with prose in it is not a formula — it is a price */
const CJK = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u
/** the characters a backslash turns into literals (inline) */
const ESCAPABLE = new Set('*_~`=$[]().!\\')
/** … and the ones that start a block: they are unescaped by the Space / Enter
 *  that would otherwise turn the line into a block */
const ESCAPED_MARKER = /^\\([#>+*-]|1[.)])$/
/** anything that is not layout space or a line break */
const NOT_SPACE = /[^ \t\u00a0\u200B\n]/
/** the characters that can close an inline construct */
const CLOSERS = '*_~`=$)]'

const isText = (n) => !!n && n.nodeType === Node.TEXT_NODE
const isBlock = (n) => n.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has(n.nodeName)
const isAtom = (n) => n.nodeType === Node.ELEMENT_NODE && n.matches(ATOMS)
/** the node itself, or the text inside it, belongs to a non-text helper */
const isSkipped = (n) => {
  if (isAtom(n)) return true
  const p = isText(n) ? n.parentNode : null
  return !!(p && p.closest && p.closest(ATOMS))
}
/** nothing but space (optionally one line break) from here on */
const blankToLineEnd = (s) => !NOT_SPACE.test(s) || /^[ \t\u00a0\u200B]*\n/.test(s)

/** execCommand fires no `input` event — nudge the editor so its debounced
 *  save (bound via @input) picks the change up */
function notify(editor) {
  editor.dispatchEvent(new Event('input', { bubbles: true }))
}

const exec = (cmd, v) => document.execCommand(cmd, false, v ?? null)

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/* ------------------------------------------------------------------ */
/* where the caret is                                                  */
/* ------------------------------------------------------------------ */

/** the collapsed caret, when it sits inside the editor */
/** the collapsed caret, when it sits inside the editor */
export function caret(editor) {
  const sel = window.getSelection()
  if (!sel || !sel.isCollapsed || sel.rangeCount !== 1) return null
  let node = sel.anchorNode
  let offset = sel.anchorOffset
  // Blink leaves the caret on the block behind its last text node (a click to
  // the right of a line ends there) — that text node is the better address
  if (node?.nodeType === Node.ELEMENT_NODE && offset > 0) {
    const behind = node.childNodes[offset - 1]
    if (isText(behind)) {
      node = behind
      offset = behind.data.length
    }
  }
  if (!node || !editor.contains(node)) return null
  return { sel, node, offset }
}

/** put the caret right behind a node */
function caretAfter(node) {
  const r = document.createRange()
  r.setStartAfter(node)
  r.collapse(true)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(r)
}

/** the highest ancestor of `node` that still lives inside one block of text */
function inlineTop(node, editor) {
  let n = node
  while (n.parentNode && n.parentNode !== editor && !isBlock(n.parentNode)) n = n.parentNode
  return n
}

/** the block element the caret is in (null in a bare run under the editor) */
function blockAround(editor) {
  const c = caret(editor)
  if (!c) return null
  let el = isText(c.node) ? c.node.parentNode : c.node
  while (el && el !== editor && !isBlock(el)) el = el.parentNode
  return el && el !== editor ? el : null
}

/** is the caret inside something matching the selector? */
function inside(c, editor, selector) {
  let el = isText(c.node) ? c.node.parentNode : c.node
  while (el && el !== editor) {
    if (el.matches && el.matches(selector)) return true
    el = el.parentNode
  }
  return false
}

/** the flattened length of a node (text chars, one per <br> and <img>) */
function flatLen(node) {
  if (isText(node)) return isSkipped(node) ? 0 : node.data.length
  if (node.nodeName === 'BR' || node.nodeName === 'IMG') return 1
  if (isAtom(node)) return 0
  let n = 0
  for (const k of node.childNodes) n += flatLen(k)
  return n
}

/**
 * The caret's line as plain text — a "\n" for every `<br>` — plus the map
 * back into the DOM.
 *
 * The editors hold two shapes: real blocks (`<div>`, `<li>`, …) and bare runs
 * of inline nodes directly under the editor (the first line of a note typed
 * into an empty editor stays that way). The "block" of a line is therefore
 * either the surrounding block element or that run of inline siblings.
 *
 *   text     the block's text (the lines above the caret included)
 *   index    the caret's offset in it
 *   marker   the text from the start of the caret's visual line to the caret
 *   alone    nothing but space / line breaks shares the caret's line
 */
function lineModel(editor, c) {
  // which sibling nodes make up the block
  let nodes
  let index = -1
  if (c.node === editor) {
    // a position between the editor's own children: the run of inline
    // siblings around it
    const kids = editor.childNodes
    const k = Math.min(c.offset, kids.length)
    let start = k
    while (start > 0 && !isBlock(kids[start - 1])) start--
    let end = k
    while (end < kids.length && !isBlock(kids[end])) end++
    nodes = Array.from(kids).slice(start, end)
    index = 0
    for (let i = start; i < k; i++) index += flatLen(kids[i])
  } else {
    const top = inlineTop(c.node, editor)
    if (isBlock(top)) nodes = [top]
    else {
      const kids = Array.from(top.parentNode.childNodes)
      const k = kids.indexOf(top)
      let a = k
      while (a > 0 && !isBlock(kids[a - 1])) a--
      let b = k + 1
      while (b < kids.length && !isBlock(kids[b])) b++
      nodes = kids.slice(a, b)
    }
  }

  const spans = []
  let text = ''
  const visit = (node) => {
    if (isText(node)) {
      if (node === c.node) index = text.length + c.offset
      if (isSkipped(node)) return
      spans.push({ node, start: text.length })
      text += node.data
      return
    }
    if (node.nodeName === 'BR') { text += '\n'; return }
    if (node.nodeName === 'IMG') { text += '\uFFFC'; return }
    if (isAtom(node)) return
    // a caret between this element's children
    if (node === c.node && index < 0) {
      index = text.length
      for (let i = 0; i < node.childNodes.length && i < c.offset; i++) index += flatLen(node.childNodes[i])
    }
    for (const k of node.childNodes) visit(k)
  }
  for (const n of nodes) visit(n)

  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  /** a DOM position for a text offset */
  const pointAt = (i) => {
    for (let k = spans.length - 1; k >= 0; k--) {
      const s = spans[k]
      if (i >= s.start && i <= s.start + s.node.data.length) return { node: s.node, offset: i - s.start }
    }
    return null
  }
  /** a DOM range from text offset `i` to text offset `j` */
  const rangeBetween = (i, j) => {
    const a = pointAt(i)
    const b = pointAt(j)
    if (!a || !b) return null
    const r = document.createRange()
    r.setStart(a.node, a.offset)
    r.setEnd(b.node, b.offset)
    return r
  }
  return {
    text,
    index,
    marker: text.slice(lineStart, index),
    alone: !NOT_SPACE.test(text.slice(lineStart)) && blankToLineEnd(text.slice(index)),
    rangeBetween,
    /** a range from the text offset `i` up to the caret */
    rangeFrom: (i) => rangeBetween(i, index)
  }
}

/* ------------------------------------------------------------------ */
/* block rules                                                         */
/* ------------------------------------------------------------------ */

/**
 * `mark` is the character between the brackets of a task (`[ ]` / `[x]`).
 * A space typed at the end of a line is stored as nbsp by Blink until more
 * text follows — so the brackets may hold one.
 */
const TASK_BODY = /^[-*+][ \u00a0]?[\[【]( |\u00a0|[xX])[\]】]$/
const TASK_MARK = (m) => /[xX]/.test(m[1])

const MARKERS = [
  { re: /^(#{1,6})$/, make: 'heading' },
  { re: /^[-*+]$/, make: 'ul' },
  // `1。` is `1.` under the Chinese punctuation of an input method
  { re: /^\d{1,9}[.)。．）]$/, make: 'ol' },
  { re: TASK_BODY, make: 'task' },
  // `- [ ]` is typed as a bullet first — the space after `-` makes the list
  // item before the bracket exists. The bracket then turns the empty item
  // into a task.
  { re: /^[\[【]( |\u00a0|[xX])[\]】]$/, make: 'taskify', only: 'LI', whole: true },
  { re: /^[>》]$/, make: 'quote' },
  { re: /^```[\w+#.-]*$/, make: 'code' },
  { re: /^-{3,}$|^\*{3,}$|^_{3,}$/, make: 'rule' },
  { re: /^\$\$$/, make: 'display' }
]
/** what a line can become inside a list item */
const IN_LIST = new Set(['ul', 'ol', 'task', 'taskify'])

/** the checkbox of a task item (not editable — a caret must not get into it) */
export function createTaskBox(checked) {
  const box = document.createElement('span')
  box.className = 'md-task'
  box.contentEditable = 'false'
  const input = document.createElement('input')
  input.type = 'checkbox'
  if (checked) input.setAttribute('checked', '')
  box.appendChild(input)
  return box
}

/** the list item around the caret */
function caretItem(editor) {
  const c = caret(editor)
  if (!c) return null
  return (isText(c.node) ? c.node.parentNode : c.node).closest('li')
}

/** the caret right behind the checkbox of the caret's list item */
function caretBehindBox(editor) {
  const box = caretItem(editor)?.querySelector(':scope > .md-task')
  if (box) caretAfter(box)
}

/** the checkbox in front of the caret's (empty) list item */
function addTaskBox(editor, checked) {
  const li = caretItem(editor)
  if (!li) return
  const box = createTaskBox(checked)
  li.insertBefore(box, li.firstChild)
  caretAfter(box)
}

/**
 * Put a horizontal rule in front of the (now empty) line. The caret stays on
 * the line, so typing continues below the rule.
 */
function insertRule(editor) {
  const c = caret(editor)
  if (!c) return
  const hr = document.createElement('hr')
  c.sel.getRangeAt(0).insertNode(hr)
  const p = hr.parentNode
  if (p && p !== editor && isBlock(p) && !p.textContent.trim() && p.querySelectorAll('br').length <= 1) {
    // a block that holds nothing but the rule and the line keeps its line:
    // the rule moves in front of it
    p.parentNode.insertBefore(hr, p)
    return
  }
  if (p === editor) {
    // the line is a bare run under the editor (the first line of a note):
    // the rule needs a line of its own
    const line = document.createElement('div')
    line.appendChild(document.createElement('br'))
    p.insertBefore(line, hr.nextSibling)
    const r = document.createRange()
    r.setStart(line, 0)
    r.collapse(true)
    c.sel.removeAllRanges()
    c.sel.addRange(r)
    return
  }
  caretAfter(hr)
}

/** turn the selected marker into the block `rule` asks for */
function applyMarker(editor, rule, m, whole, inList) {
  switch (rule.make) {
    case 'heading': {
      const tag = 'h' + m[1].length
      if (whole) {
        // one command → ⌘Z takes the markdown back in one step
        exec('insertHTML', `<${tag}><br></${tag}>`)
      } else {
        exec('delete')
        exec('formatBlock', tag)
      }
      break
    }
    case 'ul':
    case 'ol':
    case 'task': {
      const list = rule.make === 'ol' ? 'ol' : 'ul'
      if (whole && !inList) {
        // the marker is the whole line: the list takes its place — one
        // command, so ⌘Z brings the markdown back in one step
        if (rule.make === 'task') insertTaskList(editor, TASK_MARK(m))
        else exec('insertHTML', `<${list}><li><br></li></${list}>`)
        break
      }
      exec('delete')
      // inside a list item the same command would REMOVE the list (it is a
      // toggle) — a marker there means one level deeper
      exec(inList ? 'indent' : rule.make === 'ol' ? 'insertOrderedList' : 'insertUnorderedList')
      if (rule.make === 'task') addTaskBox(editor, TASK_MARK(m))
      break
    }
    case 'taskify':
      // the brackets become the checkbox in the same step — a checkbox added
      // afterwards would survive the ⌘Z that brings the brackets back.
      // The <br> keeps the line a line: the checkbox sits in the gutter, so
      // without it there is no in-flow content left to type into
      exec('insertHTML', `${createTaskBox(TASK_MARK(m)).outerHTML}<br>`)
      caretBehindBox(editor)
      break
    case 'quote': exec('delete'); exec('formatBlock', 'blockquote'); break
    case 'code': exec('delete'); exec('formatBlock', 'pre'); break
    case 'rule': exec('delete'); insertRule(editor); break
    // the formula editor takes over the (now empty) line
    case 'display': exec('delete'); break
  }
}

/**
 * The line becomes a task item — a list with a checkbox in front of it. The
 * caret goes behind the checkbox, so the text of the task lands in the item.
 *
 * The checkbox carries a marker while it is being inserted: the caret after
 * an `insertHTML` sits behind the whole list, and only the marker says which
 * of the boxes is the new one.
 */
function insertTaskList(editor, checked) {
  const box = createTaskBox(checked)
  box.setAttribute('data-md-new', '')
  exec('insertHTML', `<ul><li>${box.outerHTML}<br></li></ul>`)
  const fresh = editor.querySelector('[data-md-new]')
  if (!fresh) return
  fresh.removeAttribute('data-md-new')
  caretAfter(fresh)
}

/**
 * The code block ends: the empty line behind the last break leaves the
 * block (the lines above stay code), and the caret goes with it.
 */
function exitCodeBlock(editor, pre) {
  const kids = [...pre.childNodes]
  // the last break ends the last line of the block
  let cut = -1
  for (let i = kids.length - 1; i >= 0; i--) {
    if (kids[i].nodeType === 1 && kids[i].nodeName === 'BR') { cut = i; break }
  }
  const div = document.createElement('div')
  if (cut < 0) {
    // no line to leave: the whole block becomes a paragraph
    while (pre.firstChild) div.appendChild(pre.firstChild)
    pre.replaceWith(div)
  } else {
    kids[cut].remove()
    for (const node of kids.slice(cut + 1)) div.appendChild(node)
    pre.after(div)
  }
  // the zero-width helper that carried the caret would sit in front of the
  // line — and a line that starts with it is no plain line (its markdown
  // markers would not fire)
  for (const node of div.querySelectorAll('*')) {
    for (const t of node.childNodes) if (isText(t)) t.data = t.data.replace(/[\u200B]/g, '')
  }
  if (isText(div.firstChild)) div.firstChild.data = div.firstChild.data.replace(/[\u200B]/g, '')
  // an empty line needs its placeholder — and the caret needs a place to
  // stay (Chromium moves it back into the block above an empty one)
  if (!div.textContent) div.appendChild(document.createElement('br'))
  const r = document.createRange()
  r.setStart(div, 0)
  r.collapse(true)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(r)
}

/**
 * A new line inside a code block: the line break joins the block, so the
 * block stays one card instead of one card per line.
 *
 * The zero-width space behind the break carries the caret — Chromium puts
 * the caret in FRONT of a break at the end of a block, and the typed text
 * would land in the line above.
 */
function addCodeLine(editor) {
  const c = caret(editor)
  if (!c) return
  const el = isText(c.node) ? c.node.parentNode : c.node
  const pre = el?.closest?.('pre')
  if (!pre) return
  const br = document.createElement('br')
  const zwsp = document.createTextNode(ZWSP)
  if (isText(c.node)) {
    const rest = c.node.splitText(c.offset)
    rest.parentNode.insertBefore(br, rest)
    rest.parentNode.insertBefore(zwsp, rest)
  } else {
    // the block holds nothing but its placeholder: the new line goes first
    pre.insertBefore(br, pre.firstChild)
    br.after(zwsp)
  }
  const r = document.createRange()
  r.setStart(zwsp, 1)
  r.collapse(true)
  c.sel.removeAllRanges()
  c.sel.addRange(r)
}

/** Enter on an empty task item: it becomes a plain paragraph again */
function exitTaskItem(editor, li) {  // without the checkbox the item is simply an empty list item — the line
  // break leaves the list, exactly as Enter does in any list
  li.querySelector(':scope > .md-task')?.remove()
  const r = document.createRange()
  r.setStart(li, 0)
  r.collapse(true)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(r)
  exec('insertParagraph')
}

/**
 * Handle the editor's keydown.
 *
 * Returns true when the key was consumed. `options.enabled === false` turns
 * the markdown markers off (a setting) — leaving a code block, a quote or an
 * empty task item with Enter keeps working: that is how those blocks are
 * edited, not how they are typed.
 */
export function handleMarkdownKeydown(e, editor, options = {}) {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return false
  if (e.isComposing || e.keyCode === 229) return false
  const c = caret(editor)
  if (!c) return false
  const enter = e.key === 'Enter' && !e.shiftKey
  const space = e.code === 'Space' || e.key === ' '

  if (e.key === 'Tab' && !e.shiftKey && inside(c, editor, 'pre')) {
    // inside a code block Tab indents instead of leaving the editor
    e.preventDefault()
    exec('insertText', '    ')
    notify(editor)
    return true
  }
  if (!enter && !space) return false

  // before the line breaks, a formula / an underscore pair waiting for its
  // terminator is finished
  if (enter && options.enabled !== false) commitInline(editor, c)

  if (enter) {
    const blockEl = blockAround(editor)
    // an empty line is how a quote, a code block or a task item is left
    if (blockEl && lineModel(editor, caret(editor)).alone) {
      const tag = blockEl.nodeName
      const task = tag === 'LI' && blockEl.firstElementChild?.classList.contains('md-task')
      if (tag === 'PRE' || tag === 'BLOCKQUOTE' || task) {
        e.preventDefault()
        if (task) exitTaskItem(editor, blockEl)
        else if (tag === 'PRE') exitCodeBlock(editor, blockEl)
        else exec('formatBlock', 'div')
        notify(editor)
        return true
      }
    }
    // inside a code block Enter adds a line — the block stays ONE block
    // (one grey card), not one card per line
    if (blockEl?.nodeName === 'PRE') {
      e.preventDefault()
      addCodeLine(editor)
      notify(editor)
      return true
    }
  }
  if (options.enabled === false) return false

  // ---- the markers ----
  if (!isText(c.node) || inside(c, editor, `pre, code, ${ATOMS}`)) return false
  const model = lineModel(editor, c)
  // `\#` — the line is no block, the backslash has done its job
  const escaped = model.marker.match(ESCAPED_MARKER)
  if (escaped) {
    const r = model.rangeFrom(model.index - escaped[0].length)
    if (r && r.toString() === escaped[0]) {
      c.sel.removeAllRanges()
      c.sel.addRange(r)
      exec('insertHTML', escaped[1])
    }
    return false
  }
  const found = markerAt(editor, c, model)
  if (!found) return false

  e.preventDefault()
  const rule = turnMarker(editor, found)
  if (rule.make === 'display' && typeof options.openMath === 'function') {
    options.openMath({ display: true })
  }
  notify(editor)
  return true
}

/**
 * The block marker in front of the caret, with the rule it answers to — or
 * false when the line is not a plain one or the marker cannot live there.
 *
 * `trailing` is the Space that is already in the text — it arrived inside a
 * run of committed text (see committedText) — and goes with the marker.
 */
function markerAt(editor, c, model = lineModel(editor, c), trailing = '') {
  if (!model.marker.endsWith(trailing)) return false
  const marker = model.marker.slice(0, model.marker.length - trailing.length)
  const rule = MARKERS.find((r) => r.re.test(marker))
  if (!rule) return false
  const blockEl = blockAround(editor)
  const tag = blockEl?.nodeName || ''
  // an item that has a checkbox is a task already — `[ ]` typed there stays text
  if (rule.make === 'taskify' && blockEl?.querySelector(':scope > .md-task')) return false
  // where the line lives decides what it can become: a paragraph, a heading
  // or a quote take every marker; a list item only a (nested) list
  if (tag === 'LI' && !IN_LIST.has(rule.make)) return false
  const range = model.rangeFrom(model.index - model.marker.length)
  // the range must hold exactly the marker — anything else is not a plain line
  if (!range || range.toString() !== model.marker) return false
  const whole = model.text.trim() === marker && !model.text.includes('\uFFFC')
  if (rule.only && tag !== rule.only) return false
  if (rule.whole && !whole) return false
  return { rule, m: marker.match(rule.re), whole, inList: tag === 'LI', range }
}

/** turn the marker into the block its rule asks for */
function turnMarker(editor, found) {
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(found.range)
  applyMarker(editor, found.rule, found.m, found.whole, found.inList)
  return found.rule
}

/* ------------------------------------------------------------------ */
/* inline rules                                                        */
/* ------------------------------------------------------------------ */

/**
 * The inline constructs.
 *   re       matched against the text before the caret
 *   same     the opening delimiter must not be part of a longer run of the
 *            same character (`**x*` is no italic while the bold is incomplete)
 *   noDigit  `2*3*4` is arithmetic, not emphasis
 *   price    a formula that is a price stays text (`$5 and $10`)
 *
 * Every construct is converted the moment it is complete — the closing
 * delimiter and nothing behind it. What keeps `snake_case_name` and `$5 and
 * $10` from becoming italics and formulas are the guards below them.
 */
const INLINE = [
  { tag: 'b', re: /\*\*([^*\s](?:[^*\n]*[^*\s])?)\*\*$/, same: '*', noDigit: true },
  { tag: 'b', re: /__([^_\s](?:[^_\n]*[^_\s])?)__$/, same: '_' },
  { tag: 'i', re: /\*([^*\s](?:[^*\n]*[^*\s])?)\*$/, same: '*', noDigit: true },
  { tag: 'i', re: /_([^_\s](?:[^_\n]*[^_\s])?)_$/, same: '_' },
  { tag: 's', re: /~~([^~\s](?:[^~\n]*[^~\s])?)~~$/, same: '~' },
  { tag: 'code', re: /`([^`\s](?:[^`\n]*[^`\s])?)`$/, same: '`', tick: true },
  { tag: 'mark', re: /==([^=\s](?:[^=\n]*[^=\s])?)==$/, same: '=' },
  { tag: 'a', re: /\[([^\]\s][^\]\n]*)\]\(([^)\s]+)\)$/ },
  { tag: 'math', re: /\$\$([^$\s](?:[^$\n]*[^$\s])?)\$\$$/, same: '$' },
  // anchored: the closing `$` has to be the one right in front of the caret
  { tag: 'math', re: /\$([^$\s][^$\n]*?)\$$/, price: true }
]

/** may the link be opened? (only real web addresses — never a script) */
function safeUrl(url) {
  return /^(https?:\/\/|mailto:)/i.test(url)
}

/** the markup an inline rule is replaced with (null: the construct is left alone) */
function inlineHtml(rule, m) {
  switch (rule.tag) {
    case 'math':
      return createMathElement(m[1], m[0].startsWith('$$')).outerHTML
    case 'a':
      return safeUrl(m[2]) ? `<a href="${escapeHtml(m[2])}">${escapeHtml(m[1])}</a>` : null
    default:
      return `<${rule.tag}>${escapeHtml(m[1])}</${rule.tag}>`
  }
}

/**
 * Run the inline rules at the caret. `typed` is how many characters in front
 * of the caret were just inserted — one for a key, more for what an input
 * method or a typing tool hands over in one go.
 * Returns true when something was converted.
 */
export function runInlineRules(editor, c, { commit = false, typed = 1 } = {}) {
  if (!c || !isText(c.node)) return false
  if (inside(c, editor, `pre, code, a, ${ATOMS}`)) return false
  // the visual line up to the caret — not only the caret's text node: an
  // input method commits its text as a node of its own
  const model = lineModel(editor, c)
  const base = Math.max(model.index - 4000, model.index - model.marker.length)
  let text = model.text.slice(base, model.index)
  if (text.length < 2) return false
  // spaces behind the construct stay in the text — they are not part of it
  let end = model.index
  const spaces = text.match(/[ \t]+$/)
  if (spaces) {
    text = text.slice(0, text.length - spaces[0].length)
    end -= spaces[0].length
  }
  if (text.length < 2) return false
  const last = text[text.length - 1]

  // `\*` — the backslash turns a delimiter into a literal character. (At the
  // start of a line `\*` is left alone: the Space that follows must not turn
  // the line into a list, see ESCAPED_MARKER.)
  if (typed === 1 && !commit && ESCAPABLE.has(last) && text[text.length - 2] === '\\' && !(last === '*' && !/[^ \t]/.test(text.slice(0, -2)))) {
    const r = model.rangeBetween(model.index - 2, model.index)
    if (r && r.toString() === '\\' + last) return replace(editor, r, escapeHtml(last))
    return false
  }

  // nothing can close here: the last character is no closing delimiter
  if (!commit && typed === 1 && !CLOSERS.includes(last)) return false

  // While a backtick is open everything typed is code — only the code rule
  // may fire, or `**b**` inside a span that is still being typed would be
  // pulled out of it.
  const rules = (text.match(/`/g) || []).length % 2 === 1 ? INLINE.filter((r) => r.tick) : INLINE
  for (const rule of rules) {
    const m = rule.re.exec(text)
    if (!m) continue
    const at = base + m.index
    const prev = at > 0 ? model.text[at - 1] : ''
    if (rule.same && prev === rule.same) continue
    // `2*3*4` is arithmetic, not emphasis
    if (rule.noDigit && /\d/.test(prev)) continue
    // an underscore opens no emphasis right behind a word (snake_case)
    if (rule.same === '_' && WORD.test(prev)) continue
    // a price is no formula: `$5`, `$5 and $10`, `\$`, or prose in between
    if (rule.price && (/[\d$\\]/.test(prev) || CJK.test(m[1]) || /^\d[\d.,]*(\s+|$)/.test(m[1]))) continue
    const html = inlineHtml(rule, m)
    if (!html) continue
    const r = model.rangeBetween(at, end)
    if (!r) continue
    return replace(editor, r, html + ZWSP)
  }
  return false
}

/**
 * Replace `range` with markup (one undo step). The caret goes behind the
 * result — behind the zero-width helper that carries it.
 */
function replace(editor, r, html) {
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(r)
  exec('insertHTML', html)
  const at = sel.focusNode
  if (isText(at)) {
    // Blink leaves the caret in front of a space at the end of what was
    // inserted — and drops a space that sits alone behind the caret when
    // the next character is typed. Behind that space is where the caret
    // belongs.
    let end = at
    while (isText(end.nextSibling) && /^\s*$/.test(end.nextSibling.data)) end = end.nextSibling
    if (end !== at || (sel.focusOffset < at.data.length && !/\S/.test(at.data.slice(sel.focusOffset)))) {
      sel.collapse(end, end.data.length)
    }
  }
  unbreakSpaces(at)
  notify(editor)
  return true
}

/** the text node in front of the inline run that `node` belongs to */
function textBefore(node) {
  let n = isText(node) ? node : node?.previousSibling
  while (n && n.previousSibling && !isText(n.previousSibling)) n = n.previousSibling
  const prev = n?.previousSibling
  return isText(prev) ? prev : null
}

/**
 * The spaces around what was just replaced are ordinary spaces again.
 * Replacing a run makes Blink turn the one in front of it into nbsp (so that
 * it would not collapse) — and the one behind it when the run was typed
 * right in front of it — and nothing rebalances them afterwards, because
 * typed text never lands in those nodes again.
 */
function unbreakSpaces(node) {
  const prev = textBefore(node)
  const next = isText(node) ? node.nextSibling : null
  if (prev) {
    const s = prev.data
    // a space behind another space stays (it would collapse) — and so does
    // one that opens its line
    const kept = (s.length > 1 && /\s/.test(s[s.length - 2])) || (s.length === 1 && !prev.previousSibling)
    if (!kept && s.endsWith('\u00a0')) prev.data = s.slice(0, -1) + ' '
  }
  if (isText(next)) {
    const s = next.data
    // a space behind another space stays (it would collapse)
    const kept = (s.length > 1 && /\s/.test(s[1])) || (prev && /\s/.test(prev.data[prev.data.length - 1]))
    if (!kept && s.startsWith('\u00a0')) next.data = ' ' + s.slice(1)
  }
}

/** finish the `$…$` / `_…_` the caret sits behind (Enter, or leaving the editor) */
export function commitInline(editor, c = caret(editor)) {
  return runInlineRules(editor, c, { commit: true })
}

/**
 * Handle the editor's `input` event: the inline rules, and the task list (a
 * new item inherits the checkbox of the one above).
 */
export function handleMarkdownInput(e, editor, options = {}) {
  if (!editor || e.target !== editor) return false
  if (e.inputType === 'insertParagraph') continueTaskList(editor)
  if (options.enabled === false) return false
  if (e.inputType !== 'insertText' || typeof e.data !== 'string') return false
  if (e.data.length !== 1) return committedText(editor, e.data, options)
  return runInlineRules(editor, caret(editor))
}

/**
 * A run of text inserted in one go — what a typing tool hands over (Blink
 * reports the key of such a run as 229, so the keydown handler leaves it
 * alone). Its first character still works as the terminator of `$…$` / `_…_`,
 * and its last one as the Space behind a block marker.
 */
function committedText(editor, data, options = {}) {
  const c = caret(editor)
  if (!c) return false
  if (runInlineRules(editor, c, { typed: data.length })) return true
  // the run may hold the whole construct: its last character closes as if it
  // were typed (`**b**`, `__b__ `)
  if (runInlineRules(editor, c, { typed: 1 })) return true
  const model = lineModel(editor, c)
  const last = model.marker.slice(-1)
  if (last !== ' ' && last !== '\u00a0') return false
  const found = markerAt(editor, c, model, last)
  if (!found) return false
  turnMarker(editor, found)
  // `$$` — the formula editor takes over the line
  if (found.rule.make === 'display' && typeof options.openMath === 'function') {
    options.openMath({ display: true })
  }
  return true
}

/**
 * An input method committed `e.data` in one go (the editor's
 * `compositionend`). No `input` for the commit follows a composition — this
 * is the only moment the text in front of the caret can end a `$…$` / `_…_`
 * waiting there: `$x$，其中` is a formula too.
 */
export function handleMarkdownCompositionEnd(e, editor, options = {}) {
  if (!editor || e.target !== editor) return false
  if (options.enabled === false) return false
  if (typeof e.data !== 'string' || !e.data.length) return false
  return runInlineRules(editor, caret(editor), { typed: e.data.length })
}

/** Enter in a task item: the new item is a task item too */
export function continueTaskList(editor) {
  const li = caretItem(editor)
  if (!li || !editor.contains(li) || li.querySelector(':scope > .md-task')) return false
  const box = li.previousElementSibling?.querySelector(':scope > .md-task')
  if (!box) return false
  const clone = box.cloneNode(true)
  const input = clone.querySelector('input')
  if (input) {
    input.checked = false
    input.removeAttribute('checked')
  }
  li.insertBefore(clone, li.firstChild)
  caretAfter(clone)
  return true
}

/** a click on a task checkbox: the state has to reach the saved markup */
export function syncTaskBox(target, editor) {
  const box = target && target.closest ? target.closest('.md-task') : null
  if (!box || !editor.contains(box)) return false
  const input = box.querySelector('input')
  if (!input) return false
  input.toggleAttribute('checked', input.checked)
  return true
}

/* ------------------------------------------------------------------ */
/* saving                                                              */
/* ------------------------------------------------------------------ */

/**
 * The markup that is saved: without the zero-width helpers, without the
 * transient selection class of the image tool, without the wrapper
 * `<div>`s the editing engine nests blocks in (see flatten-html.js) and with
 * the code blocks merged (a code block is one card, not one per line).
 */
export function cleanMarkdownHtml(html) {
  return mergeCodeBlocks(flattenWrappers(String(html || '')
    .replace(/[\u200B]/g, '')
    .replace(/ class="([^"]*)"/g, (_m, cls) => {
      const kept = cls.split(/\s+/).filter((k) => k && k !== 'img-selected')
      return kept.length ? ` class="${kept.join(' ')}"` : ''
    })))
}

/** only layout between two code blocks — they belong together */
const LAYOUT = /^[\s]*(?:<\/?div[^>]*>[\s]*)*$/i

/**
 * Consecutive code blocks are one block: their lines are joined with a line
 * break, so a code block is a single card. A pasted code block arrives as
 * several of them (one per line).
 */
export function mergeCodeBlocks(html) {
  const src = String(html || '')
  const re = /<pre\b([^>]*)>([\s\S]*?)<\/pre>/gi
  const parts = []
  let m
  let last = 0
  while ((m = re.exec(src))) {
    parts.push({ gap: src.slice(last, m.index), attrs: m[1], body: m[2] })
    last = re.lastIndex
  }
  if (parts.length < 2) return src
  let out = parts[0].gap
  let attrs = parts[0].attrs
  let body = parts[0].body
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i]
    if (LAYOUT.test(p.gap)) {
      // the same block: one more line
      body = body.replace(/<br>\s*$/, '') + '<br>' + p.body
      continue
    }
    out += `<pre${attrs}>${body}</pre>` + p.gap
    attrs = p.attrs
    body = p.body
  }
  return out + `<pre${attrs}>${body}</pre>` + src.slice(last)
}
