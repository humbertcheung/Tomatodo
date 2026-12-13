/**
 * Markdown pasted into a note becomes the note's rich text.
 *
 * Typing markdown is handled as you go (lib/markdown-rules.js); this is the
 * other half — a block of markdown copied from elsewhere (a .md file, Chat,
 * a web page) is rendered when it is pasted. Only plain text is considered:
 * a clipboard that carries HTML keeps its formatting, as before.
 *
 * The parser's output is reduced to what the editors can edit: a whitelist
 * of tags and attributes, links only to real web addresses, images only
 * when they are embedded (data: URLs) — and `$…$` formulas, task lists and
 * the editor's own tag names (b / i / s instead of strong / em / del).
 */
import { createMathElement, scanFormulas } from './math'
import { toast } from '../store'
import { t } from '../i18n'

/** the elements the note editors can hold */
const ALLOWED = new Set([
  'div', 'p', 'br', 'span', 'b', 'i', 'u', 's', 'code', 'mark', 'a',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'hr', 'img',
  'table', 'thead', 'tbody', 'tr', 'th', 'td'
])
const RENAME = { strong: 'b', em: 'i', del: 's', strike: 's' }

/** a block construct, an inline one, or a formula — is this text markdown? */
const BLOCK_SYNTAX = /^(?:\s{0,3})(?:#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s|>\s?|```|~~~|(?:-{3,}|\*{3,}|_{3,})\s*$|\|.*\|\s*$)/m
const INLINE_SYNTAX = /\*\*[^*\n]+\*\*|(?<![\w*])\*[^*\n]+\*(?![\w*])|~~[^~\n]+~~|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)|\$[^$\n]+\$/g

/** a formula that is only a price: `$5`, `$5.00` */
function isPrice(f) {
  return !f.display && /^\d[\d.,]*(\s+|$)/.test(f.tex)
}

/**
 * Does plain text carry markdown? Ordinary text must paste as it always did,
 * so the answer is yes only for a clear construct — never for a lone `*`,
 * `_` or `#` inside a sentence.
 */
export function looksLikeMarkdown(text) {
  const src = String(text || '')
  if (!src.trim()) return false
  if (BLOCK_SYNTAX.test(src)) return true
  // a formula is markdown too — in every spelling ($…$, $$…$$, a block of
  // its own lines)
  if (scanFormulas(src).some((f) => !isPrice(f))) return true
  INLINE_SYNTAX.lastIndex = 0
  return INLINE_SYNTAX.test(src)
}

/** the placeholder that takes a formula's place while the parser works */
const MARK_START = '\uE000'
const MARK_END = '\uE001'

/** render markdown to the editors' markup */
export async function markdownToHtml(text) {
  const { default: MarkdownIt } = await import('markdown-it')
  const md = new MarkdownIt({ html: false, linkify: false, breaks: true, typographer: false })
  const src = String(text || '')
  // The formulas are taken out of the text BEFORE the parser sees it: a
  // formula may span several lines, and the parser would split it apart at
  // every line break.
  const formulas = scanFormulas(src)
  let marked = ''
  let last = 0
  formulas.forEach((f, i) => {
    marked += src.slice(last, f.start) + MARK_START + i + MARK_END
    last = f.end
  })
  marked += src.slice(last)
  const root = document.createElement('div')
  root.innerHTML = md.render(marked)
  sanitise(root)
  putFormulas(root, formulas, src)
  toTaskLists(root)
  return root.innerHTML
}

/** keep only what the editors can edit */
function sanitise(root) {
  // deepest first: an unwrapped parent must not swallow the check of its children
  for (const node of [...root.querySelectorAll('*')].reverse()) {
    if (!node.parentNode) continue
    // the element may be replaced by its counterpart (strong → b)
    let el = node
    let tag = el.tagName.toLowerCase()
    if (RENAME[tag]) {
      const fixed = document.createElement(RENAME[tag])
      for (const a of [...el.attributes]) fixed.setAttribute(a.name, a.value)
      while (el.firstChild) fixed.appendChild(el.firstChild)
      el.replaceWith(fixed)
      el = fixed
      tag = RENAME[tag]
    }
    if (!ALLOWED.has(tag)) {
      el.replaceWith(...el.childNodes)
      continue
    }
    if (tag === 'img') {
      const src = el.getAttribute('src') || ''
      const alt = el.getAttribute('alt') || ''
      // an image that is not embedded cannot live in a local note: a link
      // keeps the reference
      if (/^data:image\//i.test(src)) {
        for (const a of [...el.attributes]) if (a.name !== 'src' && a.name !== 'alt') el.removeAttribute(a.name)
        continue
      }
      const a = document.createElement('a')
      if (/^https?:\/\//i.test(src)) a.setAttribute('href', src)
      a.textContent = alt || src
      el.replaceWith(a)
    }
  }
  for (const el of root.querySelectorAll('*')) {
    if (el.tagName === 'IMG') continue
    for (const a of [...el.attributes]) {
      if (el.tagName === 'A' && a.name === 'href' && /^(https?:\/\/|mailto:)/i.test(a.value.trim())) continue
      el.removeAttribute(a.name)
    }
  }
}

/** the placeholders become the formulas (never in code) */
function putFormulas(root, formulas, src) {
  if (!formulas.length) return
  const re = new RegExp(MARK_START + '(\\d+)' + MARK_END, 'g')
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentNode.closest('code, pre, a') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
  })
  for (const node of [...iter(walker)]) {
    const text = node.data
    if (!text.includes(MARK_START)) continue
    const frag = document.createDocumentFragment()
    let last = 0
    let m
    re.lastIndex = 0
    while ((m = re.exec(text)) !== null) {
      const f = formulas[Number(m[1])]
      if (!f) continue
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)))
      // a price is no formula: `$5 and $`, or prose in between
      const price = isPrice(f) || /\p{Script=Han}/u.test(f.tex) ||
        (!f.display && /[\d$]/.test(src[f.start - 1] || ''))
      if (price) frag.appendChild(document.createTextNode(f.source))
      else frag.appendChild(createMathElement(f.tex, f.display))
      last = m.index + m[0].length
    }
    if (!frag.childNodes.length) continue
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)))
    node.replaceWith(frag)
  }
  // a placeholder that ended up in code or in a link stays what it was
  for (const el of root.querySelectorAll('code, pre, a')) {
    for (const t of el.childNodes) {
      if (t.nodeType !== 3 || !t.data.includes(MARK_START)) continue
      t.data = t.data.replace(re, (m) => {
        const f = formulas[Number(m.slice(1, -1))]
        return f ? f.source : m
      })
    }
  }
}

function* iter(walker) {
  let n
  while ((n = walker.nextNode())) yield n
}

/** markdown-it's task lists → the editors' checkboxes */
function toTaskLists(root) {
  for (const input of [...root.querySelectorAll('li > input[type="checkbox"]')]) {
    const box = document.createElement('span')
    box.className = 'md-task'
    box.contentEditable = 'false'
    const copy = document.createElement('input')
    copy.type = 'checkbox'
    if (input.checked) copy.setAttribute('checked', '')
    box.appendChild(copy)
    input.replaceWith(box)
  }
}

/**
 * The paste handler's first stop. Returns true when the pasted text is
 * being rendered — the event is prevented at once, because the parser is
 * loaded on the first use and the default paste must not slip in before.
 */
export function tryMarkdownPaste(e, editor, { enabled = true } = {}) {
  const cd = e.clipboardData
  if (!cd || !enabled || !editor) return false
  const text = cd.getData('text/plain') || ''
  // A clipboard that carries HTML keeps its formatting — a formatted
  // paragraph of a web page, a table. But copied MARKDOWN is markdown: the
  // clipboard of a code block (a chat, a document, a web page with the
  // markdown source) carries the page's HTML as well, and that HTML shows
  // the source as it is. So the markdown wins when the text asks for it.
  if (cd.getData('text/html') && !looksLikeMarkdown(text)) return false
  if (/\\pict/i.test(cd.getData('text/rtf') || '')) return false
  if (!looksLikeMarkdown(text)) return false
  e.preventDefault()
  markdownToHtml(text)
    .then((html) => {
      editor.focus()
      document.execCommand('insertHTML', false, html)
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    .catch((e) => {
      // the parser could not be loaded: the text is pasted as it is — but
      // the user should know that the markdown was not rendered
      console.error('[markdown-paste]', e)
      toast(t('edit.mdPasteFailed'))
      editor.focus()
      document.execCommand('insertText', false, text)
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
  return true
}
