/**
 * Math formulas for the note editors — KaTeX.
 *
 * A formula lives in the note as a wrapper span that keeps the LaTeX
 * source:
 *
 *   <span class="math-tex" data-tex="x^2" contenteditable="false">…</span>
 *
 * The wrapper survives every conversion (the plain text and the RTF both
 * fall back to the source), so the formula can be edited again later. It is
 * one object to the editor (not editable inside): a keystroke or ⌫ removes
 * the whole formula instead of carving up the rendered markup.
 */
import katex from 'katex'

/** the class of the wrapper span */
export const MATH_CLASS = 'math-tex'
/** the zero-width helper that lets the caret sit right behind a formula */
export const ZWSP = '\u200B'

/** render the LaTeX into the element (throws on a bad formula) */
export function renderMath(el, tex) {
  if (!el) return false
  const source = tex ?? el.getAttribute('data-tex') ?? ''
  try {
    katex.render(source, el, {
      throwOnError: true,
      displayMode: el.dataset.display === 'block',
      output: 'html'
    })
    el.setAttribute('data-tex', source)
    el.classList.remove('math-error')
    el.contentEditable = 'false'
    return true
  } catch {
    // an invalid formula stays readable as plain source
    el.textContent = source
    el.classList.add('math-error')
    el.contentEditable = 'false'
    return false
  }
}

/** render every formula inside a root element */
export function renderMathIn(root) {
  if (!root) return
  for (const el of root.querySelectorAll(`.${MATH_CLASS}`)) {
    // already rendered (the stored markup carries the KaTeX output)
    if (el.querySelector('.katex')) el.contentEditable = 'false'
    else renderMath(el)
  }
}

/** build the wrapper element for a formula */
export function createMathElement(tex, display = false) {
  const span = document.createElement('span')
  span.className = MATH_CLASS
  span.dataset.tex = tex
  if (display) span.dataset.display = 'block'
  renderMath(span, tex)
  return span
}

/**
 * The formulas in a text.
 *
 * The markdown way is `$…$` (inline) and `$$…$$` (a block of its own); the
 * LaTeX way is `\(…\)` and `\[…\]`. A block may span several lines, and a
 * copied formula comes with either spelling — both are found here.
 *
 * Returns the found formulas with their place in the text:
 *   { start, end, tex, display }
 */
export function scanFormulas(text) {
  const src = String(text || '')
  const out = []
  const re = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$|\\\[([\s\S]+?)\\\]|\\\(([^)\n]+?)\\\)/g
  let m
  while ((m = re.exec(src)) !== null) {
    const display = m[1] !== undefined || m[3] !== undefined
    const tex = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim()
    if (!tex) continue
    out.push({ start: m.index, end: m.index + m[0].length, tex, display, source: m[0] })
  }
  return out
}

/**
 * Insert a formula at the caret.
 * Returns the created element, or null when there was no editor.
 */
export function insertMath(editor, tex, display = false) {
  if (!editor || !tex) return null
  editor.focus()
  const span = createMathElement(tex, display)
  const sel = window.getSelection()
  if (sel && sel.rangeCount && editor.contains(sel.anchorNode)) {
    const range = sel.getRangeAt(0)
    range.deleteContents()
    range.insertNode(span)
  } else {
    editor.appendChild(span)
  }
  // the caret goes behind the zero-width helper: a formula is not editable,
  // so right behind it there is nowhere to put a caret (and nothing could be
  // typed) — the helper is dropped again when the note is saved
  const helper = document.createTextNode(ZWSP)
  span.after(helper)
  if (sel) {
    const after = document.createRange()
    after.setStart(helper, helper.data.length)
    after.collapse(true)
    sel.removeAllRanges()
    sel.addRange(after)
  }
  editor.dispatchEvent(new Event('input', { bubbles: true }))
  return span
}

/** the LaTeX source of a formula element */
export function mathSource(el) {
  if (!el) return ''
  return el.getAttribute('data-tex') || el.textContent || ''
}
