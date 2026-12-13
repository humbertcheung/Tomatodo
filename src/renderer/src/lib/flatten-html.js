/**
 * The structure of a note's markup.
 *
 * Blink puts every block that is typed into an empty line inside that
 * line's `<div>` — so a note of ten lists nests ten levels deep while it is
 * being edited. The wrappers carry nothing (no attributes, no text): when a
 * note is saved the blocks take their place, and the stored markup reads
 * like the page looks.
 *
 * Pure string work (no DOM): it runs on every save, in both note editors.
 */

/** the elements that open a block of their own */
const BLOCK_LEVEL = new Set([
  'DIV', 'P', 'UL', 'OL', 'LI', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'HR', 'BLOCKQUOTE',
  'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE', 'FIGURE', 'FIGCAPTION', 'DETAILS'
])
/** elements that never have a closing tag */
const VOID = new Set(['BR', 'HR', 'IMG', 'INPUT', 'COL', 'WBR', 'AREA', 'BASE', 'EMBED', 'SOURCE', 'TRACK'])

/**
 * The ranges of the wrapper tags of one nesting level: `[from, to]` pairs,
 * outermost first; null when there is nothing to unwrap — or the markup is
 * not well-formed enough to be sure (KaTeX's XML, say).
 */
function wrapperCuts(html) {
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g
  const cuts = []
  /** the open elements: `{ name, kids, text, plain, start }` */
  const stack = []
  let at = 0
  let m
  while ((m = re.exec(html)) !== null) {
    const name = m[2].toUpperCase()
    const top = stack[stack.length - 1]
    // text (other than layout space) directly inside the open element
    if (top && /\S/.test(html.slice(at, m.index))) top.text = true
    at = m.index + m[0].length
    if (m[1]) {
      const open = stack.pop()
      // a closing tag that does not match: the markup is not what it seems
      if (!open || open.name !== name) return null
      if (open.plain && open.kids.length && !open.text && open.kids.every((k) => BLOCK_LEVEL.has(k))) {
        cuts.push([open.start, open.start + 5], [m.index, at])
      }
    } else {
      if (top) top.kids.push(name)
      if (!VOID.has(name) && !m[0].endsWith('/>')) {
        stack.push({ name, kids: [], text: false, plain: m[0] === '<div>', start: m.index })
      }
    }
  }
  return stack.length ? null : (cuts.length ? cuts : null)
}

/**
 * Drop every `<div>` that holds nothing but whole blocks.
 *
 * @param {string} html
 */
export function flattenWrappers(html) {
  let out = String(html || '')
  for (let pass = 0; pass < 60; pass++) {
    const cuts = wrapperCuts(out)
    if (!cuts) break
    // they were found innermost first: cut them in document order
    cuts.sort((a, b) => a[0] - b[0])
    let next = ''
    let last = 0
    for (const [from, to] of cuts) {
      next += out.slice(last, from)
      last = to
    }
    out = next + out.slice(last)
  }
  return out
}
