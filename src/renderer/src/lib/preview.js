/**
 * The preview of a note in the list and on the card.
 *
 * The note's text is shown — but its formulas are rendered: the plain text
 * of a note falls back to the LaTeX source (`$x^2$`), and a preview that
 * shows the source reads like a broken note.
 *
 * The text is escaped, the formulas are rendered by KaTeX — so the result
 * can go into the page as it is.
 */
import katex from 'katex'
import { scanFormulas } from './math'

/** the same note is previewed in the list and on the card — once is enough */
const cache = new Map()
const CACHE_MAX = 300

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** one formula, rendered (a broken one stays readable as its source) */
function renderFormula(tex) {
  try {
    return katex.renderToString(tex, { throwOnError: false, displayMode: false, output: 'html' })
  } catch {
    return escapeHtml(tex)
  }
}

/**
 * The preview of a note: its text with the formulas rendered, cut after
 * `limit` characters of text.
 *
 * @param {string} text  the plain text of the note
 * @param {number} limit  how much text the preview shows
 */
export function previewHtml(text, limit = 80) {
  const src = String(text || '')
  const key = `${limit}|${src}`
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  const html = build(src, limit)
  if (cache.size > CACHE_MAX) cache.clear()
  cache.set(key, html)
  return html
}

function build(src, limit) {
  let out = ''
  let used = 0
  let last = 0
  for (const f of scanFormulas(src)) {
    const room = limit - used
    if (room <= 0) break
    const chunk = src.slice(last, f.start)
    const text = chunk.length > room ? chunk.slice(0, room) : chunk
    out += escapeHtml(text)
    used += text.length
    last = f.start
    if (used >= limit) break
    out += renderFormula(f.tex)
    // a formula takes room in the line too — its source counts
    used += f.tex.length
    last = f.end
  }
  if (used < limit) out += escapeHtml(src.slice(last, last + (limit - used)))
  return out
}
