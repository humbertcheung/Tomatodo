/**
 * Rich-text commands shared by the note editors (the side panel and the
 * sticky popup) and by the task-note editor.
 *
 * What lives here:
 *   - the formatting commands (bold / italic / underline / strike-through)
 *   - the font size and font colour tools
 *   - the keyboard shortcuts (⌘/Ctrl + B/I/U/T and ⌘/Ctrl + +/-)
 *   - a block-aware plain-text serialiser for the clipboard
 *
 * The clipboard part matters: Chromium's own plain-text serialisation turns
 * every BLOCK boundary into two line breaks, so a note without blank lines
 * came out with them and a single blank line came out doubled. The
 * serialiser below ends a line exactly where the browser renders one.
 */

/** the tags that end a line, exactly like the browser renders them */
const BLOCK_TAGS = new Set([
  'p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'pre', 'section', 'article', 'tr', 'td', 'th', 'ul', 'ol', 'table'
])

export const FONT_MIN = 10
export const FONT_MAX = 72
export const FONT_STEP = 2

/* ------------------------------------------------------------------ */
/* the plain text of a selection (clipboard)                           */
/* ------------------------------------------------------------------ */

/**
 * The plain text of a DOM range, keeping the note's line structure.
 * `<br>` breaks the line, a block ends the line, an empty block is one
 * empty line. A formula becomes its LaTeX source and a task checkbox its
 * markdown, so the clipboard always gets something that means the same; a
 * rule separates the text with a blank line.
 */
export function rangeToPlainText(range) {
  if (!range) return ''
  const container = document.createElement('div')
  container.appendChild(range.cloneContents())

  const lines = []
  let cur = ''
  let ended = false
  const addText = (s) => { cur += s; ended = false }
  const endLine = () => { lines.push(cur); cur = ''; ended = true }

  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.textContent.replace(/[\u200B]/g, '')
        // whitespace between two blocks is layout, not content
        if (ended && !text.trim()) continue
        addText(text)
        continue
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue
      const tag = child.tagName.toLowerCase()
      if (tag === 'br') { endLine(); continue }
      if (tag === 'img') { addText('[图片]'); continue }
      if (child.classList.contains('math-tex')) {
        addText(`$${child.getAttribute('data-tex') || ''}$`)
        continue
      }
      if (child.classList.contains('md-task')) {
        addText(child.querySelector('input')?.checked ? '[x] ' : '[ ] ')
        continue
      }
      // a rule is a blank line
      if (tag === 'hr') { if (!ended) endLine(); endLine(); continue }
      if (BLOCK_TAGS.has(tag)) {
        // a block that opens while a line still collects text (a nested list
        // item) starts a line of its own; an empty block keeps its empty line
        if (cur !== '') endLine()
        ended = false
        walk(child)
        // the block ends → the next content starts on a new line — unless the
        // block already ended with a <br>, which broke the line itself
        if (!ended) endLine()
      } else {
        walk(child)
      }
    }
  }
  walk(container)
  if (cur !== '') lines.push(cur)
  // no leading / trailing blank lines
  while (lines.length && lines[0].trim() === '') lines.shift()
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop()
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* formatting commands                                                 */
/* ------------------------------------------------------------------ */

/** execCommand does not fire `input` — nudge the editor so its debounced
 *  save (bound via @input) picks the change up */
function notify(editor) {
  editor.dispatchEvent(new Event('input', { bubbles: true }))
}

/** bold / italic / underline / strike-through */
export function toggleFormat(editor, cmd) {
  if (!editor) return
  editor.focus()
  document.execCommand(cmd, false, null)
  notify(editor)
}

/** the font colour of the selection (a CSS colour string) */
export function applyTextColor(editor, color) {
  if (!editor || !color) return
  editor.focus()
  // styleWithCSS keeps the DOM clean spans instead of <font color=…>
  document.execCommand('styleWithCSS', false, true)
  document.execCommand('foreColor', false, color)
  document.execCommand('styleWithCSS', false, false)
  notify(editor)
}

/** the size the caret / selection currently shows */
export function currentFontSize(editor) {
  if (!editor) return 13
  const sel = window.getSelection()
  let el = editor
  if (sel && sel.rangeCount && editor.contains(sel.anchorNode)) {
    el = sel.anchorNode
    if (el.nodeType === Node.TEXT_NODE) el = el.parentElement
  }
  const size = parseFloat(window.getComputedStyle(el).fontSize)
  return Number.isFinite(size) ? size : 13
}

/**
 * Apply a font size.
 *
 * With a selection the size is applied to the selected text; without one
 * it is applied to the whole note (every block, and the parts that already
 * carry their own size are scaled with it).
 */
export function setFontSize(editor, size) {
  if (!editor) return
  const px = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(size)))
  const sel = window.getSelection()
  const range = sel && sel.rangeCount && editor.contains(sel.anchorNode) ? sel.getRangeAt(0) : null
  const hasSelection = !!(range && !range.collapsed)

  editor.focus()

  if (hasSelection) {
    const span = document.createElement('span')
    span.style.fontSize = px + 'px'
    try {
      range.surroundContents(span)
    } catch {
      // the selection cuts through an element → wrap the extracted fragment
      const frag = range.extractContents()
      span.appendChild(frag)
      range.insertNode(span)
    }
    // surroundContents REPLACES the range's content, so the old selection
    // ends up detached — without restoring it the user could only change the
    // size ONCE (the next keystroke had nothing selected any more)
    selectContents(span)
  } else {
    const base = currentFontSize(editor)
    const ratio = base > 0 ? px / base : 1
    // the parts that already carry a size keep their relative scale
    editor.querySelectorAll('[style*="font-size"]').forEach((el) => {
      const cur = parseFloat(el.style.fontSize)
      if (Number.isFinite(cur)) el.style.fontSize = Math.round(cur * ratio) + 'px'
    })
    for (const node of [...editor.childNodes]) {
      if (node.nodeType === Node.TEXT_NODE) {
        const span = document.createElement('span')
        span.style.fontSize = px + 'px'
        node.parentNode.insertBefore(span, node)
        span.appendChild(node)
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        node.style.fontSize = px + 'px'
      }
    }
  }
  notify(editor)
}

/** one step bigger / smaller */
export function bumpFontSize(editor, delta) {
  setFontSize(editor, currentFontSize(editor) + delta * FONT_STEP)
}

/** select the content of an element (used to keep a selection alive) */
function selectContents(el) {
  const sel = window.getSelection()
  if (!sel) return
  const range = document.createRange()
  range.selectNodeContents(el)
  sel.removeAllRanges()
  sel.addRange(range)
}

/* ------------------------------------------------------------------ */
/* reset the character formatting                                     */
/* ------------------------------------------------------------------ */

/** the inline styles that carry the character formatting */
const STYLE_TAGS = /^(font-weight|font-style|font-size|text-decoration|color|background-color|font-family)$/i

/** drop the character formatting of every element inside a node */
function cleanFormatting(node) {
  // a formula and a task checkbox are not formatting — their markup stays
  for (const el of [...node.querySelectorAll('*')].filter((e) => !e.closest('.math-tex, .md-task'))) {
    const tag = el.tagName.toUpperCase()
    if (['B', 'I', 'U', 'S', 'STRIKE', 'STRONG', 'EM', 'FONT', 'SPAN', 'MARK', 'CODE', 'A'].includes(tag)) {
      const parent = el.parentNode
      if (!parent) continue
      while (el.firstChild) parent.insertBefore(el.firstChild, el)
      parent.removeChild(el)
      continue
    }
    const style = el.getAttribute('style')
    if (!style) continue
    const kept = style
      .split(';')
      .filter((d) => d && !STYLE_TAGS.test(d.split(':')[0].trim()))
      .join(';')
    if (kept.trim()) el.setAttribute('style', kept)
    else el.removeAttribute('style')
  }
}

/**
 * Reset the character formatting — of the selection, or of the whole note
 * when nothing is selected.
 */
export function resetFormat(editor) {
  if (!editor) return
  const sel = window.getSelection()
  const range = sel && sel.rangeCount && editor.contains(sel.anchorNode) ? sel.getRangeAt(0) : null
  editor.focus()
  if (range && !range.collapsed) {
    document.execCommand('removeFormat', false, null)
    // Chromium's removeFormat keeps the colour and the size — strip them too
    const frag = range.cloneContents()
    cleanFormatting(frag)
    range.deleteContents()
    range.insertNode(frag)
    const sel2 = window.getSelection()
    if (sel2 && sel2.rangeCount) {
      const r2 = sel2.getRangeAt(0)
      const after = r2.cloneRange()
      after.selectNodeContents(frag)
      sel2.removeAllRanges()
      sel2.addRange(after)
    }
  } else {
    cleanFormatting(editor)
  }
  notify(editor)
}

/* ------------------------------------------------------------------ */
/* keyboard shortcuts                                                  */
/* ------------------------------------------------------------------ */

const TOGGLE_KEYS = {
  KeyB: 'bold',
  KeyI: 'italic',
  KeyU: 'underline',
  KeyT: 'strikeThrough'
}

/**
 * Handle the editor shortcuts.
 *
 * ⌘/Ctrl + B / I / U / T  → bold / italic / underline / strike-through
 * ⌘/Ctrl + +/-             → the font size up / down
 *
 * Returns true when the key was handled. The ⌥⌘C / ⌥⌘V format painter is
 * NOT handled here (it carries the Alt key).
 */
export function handleEditorShortcuts(e, editor) {
  if (!editor) return false
  if (!(e.metaKey || e.ctrlKey)) return false
  if (e.altKey) return false
  const cmd = TOGGLE_KEYS[e.code]
  if (cmd) {
    e.preventDefault()
    // the app's own window handler binds ⌘B to "toggle the side panel" —
    // stop the event here so the editor's bold wins
    e.stopPropagation()
    toggleFormat(editor, cmd)
    return true
  }
  if (e.code === 'Equal' || e.code === 'NumpadAdd') {
    e.preventDefault()
    e.stopPropagation()
    bumpFontSize(editor, 1)
    return true
  }
  if (e.code === 'Minus' || e.code === 'NumpadSubtract') {
    e.preventDefault()
    e.stopPropagation()
    bumpFontSize(editor, -1)
    return true
  }
  return false
}

/* ------------------------------------------------------------------ */
/* the clipboard                                                       */
/* ------------------------------------------------------------------ */

/**
 * Copy handler for the editors: Chromium's own plain-text flavour adds a
 * line break per block boundary, so the pasted text came out with blank
 * lines the note never had. Write the block-aware text instead and leave
 * the rich (HTML) flavour to the browser.
 */
export function copySelection(e, editor) {
  const sel = window.getSelection()
  if (!sel || !sel.rangeCount) return
  const range = sel.getRangeAt(0)
  if (range.collapsed) return
  if (!editor || !editor.contains(range.commonAncestorContainer)) return
  const text = rangeToPlainText(range)
  if (!e.clipboardData) return
  e.clipboardData.setData('text/plain', text)
  e.preventDefault()
}
