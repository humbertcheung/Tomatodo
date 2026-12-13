/**
 * RTF pipeline — original implementation.
 *
 * Every note is stored as an RTF document (Curiota-style), so rich text and
 * embedded images survive round-trips and interoperate with Word / Pages.
 *   htmlToRtf(html)  → RTF document text
 *   rtfToHtml(rtf)   → HTML for the editor / preview
 *   rtfToText(rtf)   → plain text for list previews
 */

/* ---------------- HTML → RTF ---------------- */

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;' }

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

function rtfEscape(text) {
  let out = ''
  for (const ch of text) {
    const code = ch.codePointAt(0)
    if (ch === '\\') out += '\\\\'
    else if (ch === '{') out += '\\{'
    else if (ch === '}') out += '\\}'
    else if (ch === '\n') out += '\\line '
    else if (code < 128) out += ch
    else if (code <= 0xFFFF) {
      let v = code > 32767 ? code - 65536 : code
      out += `\\u${v}?`
    } else {
      const v = code - 0x10000
      const hi = 0xD800 + (v >> 10)
      const lo = 0xDC00 + (v & 0x3FF)
      out += `\\u${hi > 32767 ? hi - 65536 : hi}?\\u${lo > 32767 ? lo - 65536 : lo}?`
    }
  }
  return out
}

function dataUrlToRtfPict(dataUrl) {
  const m = /^data:(image\/[a-zA-Z+]+);base64,(.*)$/s.exec(dataUrl)
  if (!m) return ''
  const mime = m[1].toLowerCase()
  const kind = mime === 'image/jpeg' ? 'jpegblip' : mime === 'image/gif' ? 'gifblip' : 'pngblip'
  const b64 = m[2].replace(/\s+/g, '')
  const hex = b64ToHex(b64)
  // keep the picture's proportions: \picwgoal/\pichgoal are in twips
  const size = imagePixelSize(mime, m[2])
  const { pw, ph } = pictureGoals(size)
  return `{\\pict\\${kind}\\picwgoal${pw}\\pichgoal${ph}\n${hex}\n}`
}

/** natural pixel size of an image, so the RTF can preserve its aspect ratio */
function imagePixelSize(mime, b64) {
  try {
    const bin = atob(b64.replace(/\s+/g, ''))
    if (mime === 'image/png' && bin.length > 24) {
      const w = (bin.charCodeAt(16) << 24) | (bin.charCodeAt(17) << 16) | (bin.charCodeAt(18) << 8) | bin.charCodeAt(19)
      const h = (bin.charCodeAt(20) << 24) | (bin.charCodeAt(21) << 16) | (bin.charCodeAt(22) << 8) | bin.charCodeAt(23)
      if (w > 0 && h > 0) return { w: w >>> 0, h: h >>> 0 }
    }
    if (mime === 'image/gif' && bin.length > 10) {
      const w = bin.charCodeAt(6) | (bin.charCodeAt(7) << 8)
      const h = bin.charCodeAt(8) | (bin.charCodeAt(9) << 8)
      if (w > 0 && h > 0) return { w, h }
    }
    if (mime === 'image/jpeg') {
      let i = 2
      while (i < bin.length - 9) {
        if (bin.charCodeAt(i) !== 0xff) { i++; continue }
        const marker = bin.charCodeAt(i + 1)
        // SOF0..SOF15 (excluding DHT/DAC/RST) carry the frame size
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          const h = (bin.charCodeAt(i + 5) << 8) | bin.charCodeAt(i + 6)
          const w = (bin.charCodeAt(i + 7) << 8) | bin.charCodeAt(i + 8)
          if (w > 0 && h > 0) return { w, h }
        }
        const len = (bin.charCodeAt(i + 2) << 8) | bin.charCodeAt(i + 3)
        i += 2 + len
      }
    }
  } catch { /* unknown size */ }
  return null
}

/**
 * Convert a pixel size into RTF goal sizes (twips) that keep the aspect
 * ratio and fit inside a sensible box.
 */
function pictureGoals(size) {
  const MAX_W = 5760 // 4 inches
  const MAX_H = 4320 // 3 inches
  if (!size) return { pw: MAX_W, ph: Math.round(MAX_W / 2) }
  const tw = size.w * 15 // 96 dpi px → twips
  const th = size.h * 15
  const k = Math.min(1, MAX_W / tw, MAX_H / th)
  return { pw: Math.max(1, Math.round(tw * k)), ph: Math.max(1, Math.round(th * k)) }
}

function b64ToHex(b64) {
  const bin = atob(b64)
  let out = ''
  for (let i = 0; i < bin.length; i++) out += bin.charCodeAt(i).toString(16).padStart(2, '0')
  return out
}

function dataUrlBytes(dataUrl) {
  const m = /^data:(image\/[a-zA-Z+]+);base64,(.*)$/s.exec(dataUrl)
  if (!m) return null
  const bin = atob(m[2].replace(/\s+/g, ''))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return { mime: m[1].toLowerCase(), bytes }
}

/** a CSS colour -> [r, g, b] (hex, #rgb and rgb()/rgba()) */
function parseCssColor(value) {
  if (!value) return null
  const v = String(value).trim().toLowerCase()
  let m = /^#([0-9a-f]{3})$/.exec(v)
  if (m) {
    const h = m[1]
    return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)]
  }
  m = /^#([0-9a-f]{6})$/.exec(v)
  if (m) {
    const h = m[1]
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(v)
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])]
  return null
}

/**
 * The colours every document carries, at FIXED indexes: RTF's \highlight
 * only reaches index 16, so they come before the note's own text colours.
 */
const FIXED_COLORS = [
  [255, 220, 0],    // 1 — the highlight of ==text==
  [243, 243, 243],  // 2 — the shade of a code block
  [28, 100, 220]    // 3 — a link
]
const HL = 1
const CODE_SHADE = 2
const LINK_COLOR = 3

/** the bullets of the three list levels: • ◦ ◆ */
const BULLETS = ['\\u8226?', '\\u9702?', '\\u9670?']

/**
 * The list table of a document: one bullet list (\ls1) and one numbered list
 * per <ol> (\ls2, \ls3…), so every numbered list starts at 1 again.
 *
 * @param {number} numbered how many numbered lists the document has
 */
function buildListTable(numbered) {
  const indent = (i) => `\\fi-360\\li${720 * (i + 1)}\\lin${720 * (i + 1)}`
  const bulletLevel = (i, id) => `{\\listlevel\\levelnfc23\\levelnfcn23\\leveljc0\\leveljcn0\\levelfollow0\\levelstartat1\\levelspace360\\levelindent0{\\*\\levelmarker {\\${['disc', 'circle', 'diamond'][i]}}}{\\leveltext\\leveltemplateid${100 * id + i + 1}\\'01\\uc0\\u${[8226, 9702, 9670][i]} ;}{\\levelnumbers;}${indent(i)} }`
  const numberLevel = (i, id) => `{\\listlevel\\levelnfc0\\levelnfcn0\\leveljc0\\leveljcn0\\levelfollow0\\levelstartat1\\levelspace360\\levelindent0{\\*\\levelmarker {\\decimal}}{\\leveltext\\leveltemplateid${100 * id + i + 1}\\'02\\'00.;}{\\levelnumbers\\'01;}${indent(i)} }`
  const ids = numbered + 1
  const lists = []
  const overrides = []
  for (let id = 1; id <= ids; id++) {
    const level = id === 1 ? bulletLevel : numberLevel
    lists.push(`{\\list\\listtemplateid${id}\\listhybrid${[0, 1, 2].map((i) => level(i, id)).join('')}{\\listname ;}\\listid${id}}`)
    overrides.push(`{\\listoverride\\listid${id}\\listoverridecount0\\ls${id}}`)
  }
  return `{\\*\\listtable${lists.join('')}}\n{\\*\\listoverridetable${overrides.join('')}}\n`
}

/**
 * The colour table of a document.
 *
 * RTF refers to colours by index, so the table has to be known before the
 * body is written — the text colours are collected in a first pass over the
 * markup.
 */
function buildColorTable(src) {
  const colors = FIXED_COLORS.map((c) => c.slice())
  const index = new Map(FIXED_COLORS.map((c, i) => [c.join(','), i + 1]))
  const re = /color\s*:\s*([^;"']+)/gi
  let m
  while ((m = re.exec(src)) !== null) {
    const rgb = parseCssColor(m[1])
    if (!rgb) continue
    const key = rgb.join(',')
    if (index.has(key)) continue
    index.set(key, colors.length + 1)
    colors.push(rgb)
  }
  return { colors, index }
}

const BLOCK_SET = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'pre'])
/** the blocks that are a paragraph of their own wherever they sit (the
 *  editing engine nests a typed block inside the div of its line) */
const PARA_SET = new Set(['li', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const INLINE_SET = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'span', 'font', 'a', 'code', 'mark'])
/** a heading: its size (half points) and the space around it */
const HEADINGS = {
  h1: { fs: 32, props: '\\sb160\\sa80' },
  h2: { fs: 28, props: '\\sb160\\sa80' },
  h3: { fs: 26, props: '\\sb120\\sa60' },
  h4: { fs: 24, props: '\\sb120\\sa60' },
  h5: { fs: 22, props: '\\sb120\\sa60' },
  h6: { fs: 22, props: '\\sb120\\sa60' }
}

/**
 * Convert editor HTML into an RTF document.
 *
 * Every block of the note editors has its counterpart — headings, lists
 * (numbered ones with their number, task items with a checkbox), quotes,
 * code blocks, rules, tables, links (as real hyperlink fields), highlight —
 * and the character formatting sits in groups that span exactly their text.
 *
 * @param {string} html
 * @param {(dataUrl:string)=>string} [imageToPict] optional override for picture emission
 */
export function htmlToRtf(html, imageToPict = dataUrlToRtfPict) {
  const parts = []
  // a formula becomes its LaTeX source; the zero-width caret helpers vanish
  const src = stripMathSpans(String(html || '')).replace(/[\u200B]/g, '')
  const { colors, index: colorIndex } = buildColorTable(src)

  // b / i / u / s / colour index / font size (half points) / monospace
  const base = () => ({ b: false, i: false, u: false, s: false, cf: 0, fs: 22, mono: false })
  const state = base()
  /** the open inline elements: `{ tag, group, mark, link, state }` */
  const openStack = []
  const list = { ordered: false, n: 0, ls: 0 }
  const listStack = []
  let numberedLists = 0
  let bulletList = false
  let blockDepth = 0        // > 0: a block nested in a block is only a line break
  const blockStack = []     // the open blocks, outermost first
  let preDepth = 0
  let paraOpen = false      // a paragraph has started and is not closed yet
  let wrote = false         // … and holds content
  let pendingBreak = false  // a block just closed: the next content is a new line

  const tagRe = /<\s*(\/)?\s*([a-zA-Z][a-zA-Z0-9]*)([^>]*?)\/?\s*>/g
  /** is the next tag a block? (whitespace in front of one is layout) */
  const nextIsBlock = () => {
    const after = src.slice(tagRe.lastIndex, tagRe.lastIndex + 40)
    return /^\s*<\s*(\/?)\s*(div|p|li|h[1-6]|blockquote|pre|ul|ol|table|tr|td|th|hr)\b/i.test(after)
  }
  /** the tags that open a group for their text */
  const closeOf = (st) => (st.link ? '}}}' : '}')
  const closeInline = () => {
    for (const st of openStack) if (st.group) parts.push(closeOf(st))
    openStack.length = 0
    Object.assign(state, base())
  }
  /** the property words that turn `state` into `next` */
  const diff = (next) => {
    const out = []
    if (next.b !== state.b) out.push(next.b ? '\\b' : '\\b0')
    if (next.i !== state.i) out.push(next.i ? '\\i' : '\\i0')
    if (next.u !== state.u) out.push(next.u ? '\\ul' : '\\ulnone')
    if (next.s !== state.s) out.push(next.s ? '\\strike' : '\\strike0')
    if (next.cf !== state.cf) out.push(`\\cf${next.cf}`)
    if (next.fs !== state.fs) out.push(`\\fs${next.fs}`)
    if (next.mono !== state.mono) out.push(next.mono ? '\\f2' : '\\f0')
    return out
  }
  /** code keeps its indentation: the spaces of RTF text are significant
   *  (an escaped "\ " is dropped by TextEdit), a tab is a control word */
  const rtfCode = (text) => rtfEscape(text).replace(/\t/g, '\\tab ')

  const pushText = (raw, tail = false) => {
    const text = decodeEntities(raw)
    if (!text) return
    if (preDepth) {
      parts.push(rtfCode(text))
      wrote = true
      return
    }
    // whitespace between two blocks is layout, not content
    if (!text.trim() && (!paraOpen || tail || nextIsBlock())) return
    afterBlock()
    parts.push(rtfEscape(text))
    wrote = true
    paraOpen = true
  }

  /** does a task checkbox follow directly? */
  const taskAhead = () => /^\s*<span[^>]*\bmd-task\b[^>]*>\s*<input[^>]*type="checkbox"/i
    .test(src.slice(tagRe.lastIndex, tagRe.lastIndex + 240))
  /** the nesting level of the list item that starts here (0…2) */
  const listLevel = () => Math.min(2, Math.max(0, listStack.length - 1))
  /** the marker of the list item that starts here: a number, a bullet — or
   *  nothing, because a task item brings its own checkbox */
  const listMarker = () => {
    if (taskAhead()) return ''
    if (list.ordered) {
      list.n++
      return `{\\listtext ${list.n}.\\tab}`
    }
    return `{\\listtext ${BULLETS[listLevel()]}\\tab}`
  }

  /** begin a paragraph of the given kind (closing the one before it) */
  const startParagraph = (tag, withMarker = true) => {
    if (paraOpen) parts.push('\\par\n')
    const props = []
    let marker = ''
    const heading = HEADINGS[tag]
    let fs = 22
    if (heading) {
      fs = heading.fs
      props.push(heading.props, '\\b')
    }
    if (tag === 'blockquote') props.push('\\li720\\ri180', '\\brdrl\\brdrs\\brdrw20\\brsp60')
    if (tag === 'pre') {
      // the shade of the block: three spellings, one per family of reader
      props.push('\\f2\\fs18\\li120\\ri120\\sb60\\sa60', `\\cbpat${CODE_SHADE}\\chcbpat${CODE_SHADE}\\cb${CODE_SHADE}`)
    }
    if (tag === 'li' && listStack.length) {
      const lvl = listLevel()
      props.push(`\\li${720 * (lvl + 1)}\\fi-360\\ls${list.ls}\\ilvl${lvl}`)
      if (withMarker) marker = listMarker()
    } else if (taskAhead()) {
      // a task line hangs under its checkbox
      props.push('\\tx240\\li360\\fi-360')
    }
    parts.push(`\\pard\\plain\\f0\\fs${fs}${props.join('')}\\sa0\n`)
    if (marker) parts.push(`${marker}\n`)
    closeInline()
    if (heading) state.b = true
    if (tag === 'pre') state.fs = 18
    paraOpen = true
    wrote = false
    pendingBreak = false
  }

  /** loose content (text, an image, a checkbox) that follows a closed block
   *  continues on a line of its own — inside a block with a line break,
   *  at the top level in a new paragraph */
  const afterBlock = () => {
    if (!pendingBreak) return
    pendingBreak = false
    if (preDepth) return
    if (blockDepth === 0) startParagraph('div')
    // text that follows a nested block continues the list item around it —
    // in a paragraph of its own, at the item's level and without a marker
    else if (blockStack[blockStack.length - 1] === 'li') startParagraph('li', false)
    else parts.push('\\line ')
  }

  /** how many cells the row that starts here has */
  const countCells = (rest) => {
    const end = rest.search(/<\/\s*tr\s*>/i)
    const row = end >= 0 ? rest.slice(0, end) : rest.slice(0, 6000)
    return (row.match(/<\s*(td|th)\b/gi) || []).length || 1
  }

  let last = 0
  let m
  while ((m = tagRe.exec(src)) !== null) {
    if (m.index > last) pushText(src.slice(last, m.index))
    last = tagRe.lastIndex

    const closing = !!m[1]
    const tag = m[2].toLowerCase()
    const attrs = m[3] || ''

    if (tag === 'br') { parts.push('\\line '); wrote = true; continue }

    if (tag === 'img') {
      const sm = /src\s*=\s*"([^"]+)"/i.exec(attrs)
      const imgSrc = sm ? sm[1] : ''
      if (imgSrc.startsWith('data:image/')) {
        const pict = imageToPict(imgSrc)
        if (pict) { afterBlock(); parts.push(pict); wrote = true; paraOpen = true }
      }
      continue
    }

    // a task checkbox (☐ / ☑ — SimSun carries both)
    if (tag === 'input') {
      if (/type\s*=\s*"checkbox"/i.test(attrs)) {
        afterBlock()
        parts.push(`{\\f1 ${/checked/i.test(attrs) ? '\\u9745?' : '\\u9744?'}\\tab}`)
        wrote = true
        paraOpen = true
      }
      continue
    }

    // a rule: an empty paragraph that is only a bottom border
    if (tag === 'hr') {
      if (paraOpen) parts.push('\\par\n')
      closeInline()
      parts.push('{\\pard\\brdrb\\brdrs\\brdrw6\\brsp40\\par}\n')
      paraOpen = false
      wrote = false
      pendingBreak = true
      continue
    }

    if (tag === 'ul' || tag === 'ol') {
      if (!closing) {
        listStack.push({ ...list })
        list.ordered = tag === 'ol'
        list.n = 0
        // every numbered list is a list of its own, so its count starts at 1
        if (tag === 'ol') list.ls = 2 + numberedLists++
        else {
          list.ls = 1
          bulletList = true
        }
      } else {
        Object.assign(list, listStack.pop() || { ordered: false, n: 0, ls: 0 })
        pendingBreak = true
      }
      continue
    }

    if (tag === 'table') {
      closeInline()
      // a table ends the line before it; its cells open paragraphs of their own
      pendingBreak = closing
      continue
    }

    if (tag === 'tr') {
      if (!closing) {
        if (paraOpen) parts.push('\\par\n')
        closeInline()
        const cells = countCells(src.slice(tagRe.lastIndex))
        const w = Math.floor(8640 / cells)
        let marks = ''
        for (let i = 1; i <= cells; i++) marks += `\\cellx${w * i}`
        parts.push(`{\\trowd\\trgaph108\\trleft0\\trrh300${marks}\n`)
        paraOpen = false
        wrote = false
        pendingBreak = false
      } else {
        closeInline()
        parts.push('\\row\n}\n')
        paraOpen = false
        wrote = false
        pendingBreak = true
      }
      continue
    }

    if (tag === 'td' || tag === 'th') {
      if (!closing) {
        closeInline()
        parts.push(`\\pard\\plain\\f0\\fs22\\intbl${tag === 'th' ? '\\b' : ''}\\sb60\\sa60\n`)
        if (tag === 'th') state.b = true
        pendingBreak = false
      } else {
        closeInline()
        parts.push('\\cell\n')
      }
      continue
    }

    if (BLOCK_SET.has(tag)) {
      if (!closing) {
        // an item, a quote, code or a heading is a paragraph wherever it
        // sits (a nested list only changes the level); a block nested in a
        // plain block is a line break
        if (blockDepth === 0 || PARA_SET.has(tag)) startParagraph(tag)
        else if (wrote) parts.push('\\line ')
        blockStack.push(tag)
        blockDepth++
        if (tag === 'pre') preDepth++
      } else {
        blockDepth = Math.max(0, blockDepth - 1)
        if (tag === 'pre') preDepth = Math.max(0, preDepth - 1)
        blockStack.pop()
        pendingBreak = true
      }
      continue
    }

    if (!INLINE_SET.has(tag)) continue

    if (closing) {
      // close the groups up to the matching tag (markup that interleaves
      // them must not leave a brace open)
      for (let k = openStack.length - 1; k >= 0; k--) {
        const st = openStack[k]
        if (st.group) parts.push(closeOf(st))
        Object.assign(state, st.state)
        openStack.splice(k, 1)
        if (st.tag === tag) break
      }
      continue
    }

    // ---- an inline element opens ----
    const style = attrs.toLowerCase()
    const next = { ...state }
    if (tag === 'b' || tag === 'strong' || /font-weight:\s*(bold|[6-9]00)/.test(style)) next.b = true
    if (tag === 'i' || tag === 'em' || /font-style:\s*italic/.test(style)) next.i = true
    if (tag === 'u' || /text-decoration:[^;]*underline/.test(style)) next.u = true
    if (tag === 's' || tag === 'strike' || tag === 'del' || /text-decoration:[^;]*line-through/.test(style)) next.s = true
    // the colour and the size come from the inline style
    const cm = /(?<![-\w])color\s*:\s*([^;"']+)/.exec(style)
    if (cm) {
      const rgb = parseCssColor(cm[1])
      if (rgb) next.cf = colorIndex.get(rgb.join(',')) || 0
    }
    const sm = /font-size\s*:\s*([\d.]+)px/.exec(style)
    if (sm) {
      const px = parseFloat(sm[1])
      if (Number.isFinite(px)) next.fs = Math.max(2, Math.round(px * 2))
    }
    if (tag === 'code' && !preDepth) next.mono = true

    const saved = { ...state }
    const entry = { tag, group: false, link: false, state: saved }
    const pre = diff(next)
    let prefix = ''

    if (tag === 'mark') {
      // the highlight spans the element — whatever else it carries
      // \highlight is what Word reads, \cb is what TextEdit reads
      prefix = `{\\highlight${HL}\\cb${HL} `
      entry.group = true
    }
    if (tag === 'a') {
      // a real hyperlink field: the target survives in Word / Pages / TextEdit
      const hm = /href\s*=\s*"([^"]*)"/i.exec(attrs)
      const href = hm ? decodeEntities(hm[1]).trim() : ''
      if (/^(https?:\/\/|mailto:)/i.test(href)) {
        prefix = `{\\field{\\*\\fldinst{HYPERLINK "${rtfEscape(href)}"}}{\\fldrslt{\\ul\\cf${LINK_COLOR} `
        entry.group = true
        entry.link = true
      }
    }
    if (pre.length) {
      // the trailing space delimits the last control word: without it a text
      // that starts with a digit would be read as its parameter ({\b2} = \b2)
      prefix += (entry.group ? '' : '{') + `${pre.join(' ')} `
      entry.group = true
    }
    if (prefix) parts.push(prefix)
    Object.assign(state, next)
    if (entry.group) openStack.push(entry)
  }
  if (last < src.length) pushText(src.slice(last), true)
  closeInline()

  const colorTable = `{\\colortbl ;${colors.map((c) => `\\red${c[0]}\\green${c[1]}\\blue${c[2]};`).join('')}}`
  const listTable = bulletList || numberedLists ? buildListTable(numberedLists) : ''
  return `{\\rtf1\\ansi\\ansicpg1252\\deff0\n{\\fonttbl{\\f0 Helvetica;}{\\f1 SimSun;}{\\f2 Courier New;}}\n${colorTable}\n${listTable}\\viewkind4\\uc1\n\\pard\\plain\\f0\\fs22\n${parts.join('')}\n}`
}

/* ---------------- RTF → HTML ---------------- */

function hexToDataUrl(hex, fallbackMime = 'image/png') {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '')
  if (!clean.length) return null
  const bytes = new Uint8Array(clean.length >> 1)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.substr(i * 2, 2), 16)
  // sniff mime from magic bytes
  let mime = fallbackMime
  if (bytes[0] === 0xff && bytes[1] === 0xd8) mime = 'image/jpeg'
  else if (bytes[0] === 0x47 && bytes[1] === 0x49) mime = 'image/gif'
  else if (bytes[0] === 0x89 && bytes[1] === 0x50) mime = 'image/png'
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return `data:${mime};base64,${btoa(bin)}`
}

/**
 * Parse an RTF document (subset we emit + common Word output) into HTML.
 */
export function rtfToHtml(rtf) {
  if (!rtf) return ''
  const src = String(rtf)
  let out = ''
  const stack = []
  let state = { b: false, i: false, u: false, s: false, list: false }
  let i = 0
  let pendingSkip = false
  // a hyperlink field: {\field{\*\fldinst{HYPERLINK "url"}}{\fldrslt{text}}}
  let instrDepth = -1        // the group whose instruction is being read
  let instrKind = ''         // 'field' | 'list'
  let instrText = ''
  let pendingHref = ''
  let resultDepth = -1       // the group that holds the field's visible text
  /** is the text being read the instruction / marker of such a group? */
  const capturing = () => instrDepth >= 0 && stack.length >= instrDepth

  // ---- lists -------------------------------------------------------------
  // A list paragraph carries \ls (an entry of the \listoverridetable, whose
  // \listid points into the \listtable — the first \levelnfc of a list says
  // whether it is bulleted or numbered) and \ilvl (its nesting level).
  /** index of the `}` that closes the group opening at `from` */
  const groupEnd = (from) => {
    let depth = 0
    for (let k = from; k < src.length; k++) {
      const c = src[k]
      if (c === '\\') { k++; continue }
      if (c === '{') depth++
      else if (c === '}' && --depth === 0) return k
    }
    return src.length
  }
  const lsKind = {}                       // \ls → 'ul' | 'ol'
  const tableAt = src.indexOf('{\\*\\listtable')
  if (tableAt >= 0) {
    const kind = {}                       // \listid → 'ul' | 'ol'
    let nfc = 23
    for (const m of src.slice(tableAt, groupEnd(tableAt)).matchAll(/\\(levelnfc|listid)(\d+)/g)) {
      if (m[1] === 'levelnfc') nfc = Number(m[2])
      else kind[Number(m[2])] = nfc === 23 ? 'ul' : 'ol'
    }
    const overridesAt = src.indexOf('{\\*\\listoverridetable')
    if (overridesAt >= 0) {
      let listId = 0
      for (const m of src.slice(overridesAt, groupEnd(overridesAt)).matchAll(/\\(listid|ls)(\d+)/g)) {
        if (m[1] === 'listid') listId = Number(m[2])
        else if (kind[listId]) lsKind[Number(m[2])] = kind[listId]
      }
    } else {
      // a document without an override table refers to the lists directly
      Object.assign(lsKind, kind)
    }
  }
  /** the lists that are open: `{ tag, item }` per nesting level */
  const lists = []
  let para = { ls: 0, ilvl: 0 }     // the list properties of the current paragraph
  let freshPara = true              // no text since the paragraph began
  let paraOpen = true               // a <p> is open around the current text
  let pendingLabel = ''             // the marker of a list nobody describes
  /** TextEdit ends every item with a soft break: it is not part of the item */
  const trimBreak = () => { if (out.endsWith('<br>')) out = out.slice(0, -4) }
  const closeList = () => {
    const l = lists.pop()
    trimBreak()
    push(`${l.item ? '</li>' : ''}</${l.tag}>`)
  }
  /** bring the open list markup in line with the paragraph that gets text */
  const syncList = () => {
    const tag = lsKind[para.ls || 0] || ''
    if (!tag) {
      // not a list paragraph: the open lists end here
      const open = lists.length
      while (lists.length) closeList()
      if (open) { push('<p>'); paraOpen = true }
      if (pendingLabel) { push(`${escapeHtml(pendingLabel)}&nbsp;&nbsp;`); pendingLabel = '' }
      return
    }
    pendingLabel = ''
    const level = Math.max(0, Math.min(3, para.ilvl))
    // lists deeper than the wanted level are left (each sat inside its item)
    while (lists.length > level + 1) closeList()
    const cur = lists[level]
    if (cur) {
      if (cur.tag === tag) {
        // the same list goes on: the next item of this level
        if (cur.item && freshPara) { trimBreak(); push('</li>'); cur.item = false }
      } else {
        closeList()
      }
    }
    // a list opens (a deeper one inside the item before it)
    while (lists.length < level + 1) {
      if (!lists.length) {
        // the open paragraph ends here — unless it is still empty
        if (paraOpen && out.endsWith('<p>')) out = out.slice(0, -3)
        else {
          // TextEdit ends the paragraph before a list with a soft break
          if (paraOpen && out.endsWith('<br>')) out = out.slice(0, -4)
          if (paraOpen) push('</p>')
        }
        paraOpen = false
      }
      lists.push({ tag, item: false })
      trimBreak()
      push(`<${tag}>`)
    }
    if (!lists[level].item) { push('<li>'); lists[level].item = true }
  }

  const SKIP_DESTS = ['fonttbl', 'colortbl', 'stylesheet', 'info', 'generator', 'themedata', 'latentstyles', 'datastore', 'listtable', 'listoverridetable', 'rsidtable', 'mmathPr', 'xmlnstbl', 'pgdsctbl']

  // code page for \'hh escapes (Word CN uses cp936/GBK, modern apps cp65001)
  let codepage = 'windows-1252'
  let hexBuf = []
  const flushHex = () => {
    if (!hexBuf.length) return ''
    const bytes = new Uint8Array(hexBuf)
    hexBuf = []
    let text = ''
    try {
      text = new TextDecoder(codepage, { fatal: false }).decode(bytes)
    } catch {
      text = new TextDecoder('windows-1252', { fatal: false }).decode(bytes)
    }
    return text
  }

  const skipping = () => stack.some((g) => g.skip)
  // text-level ignore: {\*\dest ...} — the destination's words are dropped,
  // but a nested \pict (Word's {\*\shppict{\pict...}}) still yields an image
  const ignoring = () => stack.some((g) => g.skip || g.ignoreText)
  /** push raw markup (tags we generate ourselves) */
  let forceOut = false          // writes even inside an ignored group
  const push = (s) => { if (forceOut || !ignoring()) out += s }
  const pushRaw = (s) => { if (!skipping()) out += s }
  /** escape a text run so literal < > & in the note cannot break the HTML */
  const escapeHtml = (s) => s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

  // Inline formatting (bold/italic/underline/strike) is tracked in `state`
  // and mirrored into the output as tags: `emitted` records which tags are
  // currently open, so a change in state emits the closing/opening tags.
  let emitted = { b: false, i: false, u: false, s: false }
  const syncTags = (closersOnly = false) => {
    const close = []
    const open = []
    if (emitted.u && !state.u) close.push('</u>')
    if (emitted.s && !state.s) close.push('</s>')
    if (emitted.i && !state.i) close.push('</i>')
    if (emitted.b && !state.b) close.push('</b>')
    if (!emitted.b && state.b) open.push('<b>')
    if (!emitted.i && state.i) open.push('<i>')
    if (!emitted.u && state.u) open.push('<u>')
    if (!emitted.s && state.s) open.push('<s>')
    const tags = closersOnly ? close : close.concat(open)
    if (!tags.length) return
    // a paragraph that has just been opened must not swallow the closers of
    // the one before it
    const tail = close.length && out.endsWith('</p><p>') ? '</p><p>'
      : (close.length && out.endsWith('<p>') ? '<p>' : '')
    if (tail) out = out.slice(0, out.length - tail.length)
    push(tags.join(''))
    if (tail) push(tail)
    emitted = closersOnly
      ? { b: emitted.b && state.b, i: emitted.i && state.i, u: emitted.u && state.u, s: emitted.s && state.s }
      : { b: state.b, i: state.i, u: state.u, s: state.s }
  }
  /** push literal text (HTML-escaped), keeping the formatting tags in sync */
  const pushText = (s) => {
    if (!s) return
    // the instruction of a field / the marker of a list item is not shown —
    // but its text is kept (it may sit in an ignored group)
    if (capturing()) { instrText += s; return }
    if (ignoring()) return
    // the tags that end close before the paragraph / item that starts
    syncTags(true)
    syncList()
    syncTags()
    push(escapeHtml(s))
    freshPara = false
  }
  /** push literal text WITHOUT escaping (for our own markup) */
  const pushMarkup = (s) => {
    if (!s) return
    syncTags()
    push(s)
  }
  /** flush any pending hex-escaped bytes as text */
  const flush = () => { const t = flushHex(); if (t) pushText(t) }

  while (i < src.length) {
    const ch = src[i]

    if (ch === '\\') {
      // \* → ignorable destination: mark the enclosing group
      if (src[i + 1] === '*') {
        flush()
        i += 2
        if (stack.length) stack[stack.length - 1].ignoreText = true
        else pendingSkip = true
        continue
      }
      // control word or symbol
      const m = /^\\([a-zA-Z]+)(-?\d+)?[ ]?/.exec(src.slice(i))
      if (m) {
        const word = m[1]
        const param = m[2] !== undefined ? parseInt(m[2], 10) : null
        i += m[0].length
        // a newline directly after a control word is the delimiter and is
        // swallowed — it is NOT a line break
        if (src[i] === '\r' || src[i] === '\n') {
          if (src[i] === '\r' && src[i + 1] === '\n') i += 2
          else i += 1
        }
        flush()
        if (word === '*') { pendingSkip = true; continue }
        if (SKIP_DESTS.includes(word)) {
          // skip the remainder of the CURRENT group
          if (stack.length) stack[stack.length - 1].skip = true
          else pendingSkip = true
          continue
        }
        switch (word) {
          case 'ansicpg': {
            const cp = param ?? 1252
            codepage = cp === 936 || cp === 950 ? 'gbk' : cp === 65001 ? 'utf-8' : 'windows-1252'
            break
          }
          case 'pard':
            para = { ls: 0, ilvl: 0 }
            freshPara = true
            break
          case 'par':
            // the items of a list are delimited by their \pard, not by paragraphs
            if (lists.length) freshPara = true
            else pushMarkup('</p><p>')
            break
          case 'ls': para = { ...para, ls: param ?? 0 }; break
          case 'row': pushMarkup('</p><p>'); break
          case 'cell': pushMarkup('&nbsp;&nbsp;&nbsp;'); break
          case 'ilvl': para = { ...para, ilvl: param ?? 0 }; break
          case 'line': pushMarkup('<br>'); break
          case 'tab':
            if (capturing()) instrText += '\t'
            else pushMarkup('&nbsp;&nbsp;&nbsp;')
            break
          case 'plain':
            // the character formatting falls back to the document default
            state = { b: false, i: false, u: false, s: false, list: false }
            syncTags()
            break
          case 'u': {
            const v = param ?? 63
            const code = v < 0 ? v + 65536 : v
            pushText(String.fromCodePoint(code))
            // skip the fallback char after \uN?
            if (src[i] === '?') i++
            break
          }
          case 'b': state = { ...state, b: param !== 0 }; break
          case 'i': state = { ...state, i: param !== 0 }; break
          case 'ul': state = { ...state, u: param !== 0 }; break
          case 'ulnone': state = { ...state, u: false }; break
          case 'strike': state = { ...state, s: param !== 0 }; break
          case 'bullet': pushMarkup('<br>• '); break
          case 'fldinst':
            if (!skipping()) { instrDepth = stack.length; instrKind = 'field'; instrText = '' }
            break
          case 'listtext':
            // {\listtext •\tab} — the marker TextEdit / Word put in front of
            // a list item; the <li> renders its own, so it is only kept for
            // a list the document does not describe
            if (!skipping()) { instrDepth = stack.length; instrKind = 'list'; instrText = '' }
            break
          case 'fldrslt':
            if (pendingHref) {
              pushMarkup(`<a href="${escapeHtml(pendingHref)}">`)
              resultDepth = stack.length
              pendingHref = ''
            }
            break
          case 'pict': {
            // {\pict\pngblip\picwgoal… <hex payload> }
            // Collect ONLY the image payload: control words and whitespace are
            // skipped, the closing brace is left for the main loop so the
            // group stack stays balanced.
            let depth = 1
            let hex = ''
            let j = i
            while (j < src.length) {
              const c = src[j]
              if (c === '{') { depth++; j++; continue }
              if (c === '}') {
                depth--
                if (depth === 0) break
                j++
                continue
              }
              if (c === '\\') {
                const cw = /^\\([a-zA-Z]+)(-?\d+)?[ ]?/.exec(src.slice(j))
                if (cw) { j += cw[0].length; continue }
                const hx = /^\\'([0-9a-fA-F]{2})/.exec(src.slice(j))
                if (hx) { hex += hx[1]; j += 4; continue }
                j++
                continue
              }
              if (/[0-9a-fA-F]/.test(c)) { hex += c; j++; continue }
              j++ // whitespace / separators
            }
            const url = hexToDataUrl(hex)
            // the picture sits in an ignored {\*\shppict} group: the list
            // markup around it is written the same way — directly
            if (url && !skipping()) {
              forceOut = true
              syncList()
              forceOut = false
              out += `<img src="${url}" />`
              freshPara = false
            }
            i = j
            continue
          }
          case 'bin': {
            // \binN → skip N bytes
            const n = param ?? 0
            i += n
            break
          }
          default: break
        }
        continue
      }
      // escaped char
      const esc = src[i + 1]
      // hex escape \'hh — collect consecutive bytes, decode with the codepage
      if (esc === "'") {
        const hex = src.substr(i + 2, 2)
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          hexBuf.push(parseInt(hex, 16))
          i += 4
          continue
        }
      }
      if (esc === '\\') { pushText('\\'); i += 2; continue }
      if (esc === '{') { pushText('{'); i += 2; continue }
      if (esc === '}') { pushText('}'); i += 2; continue }
      if (esc === '~') { pushText('&nbsp;'); i += 2; continue }
      if (esc === '-') { i += 2; continue }
      if (esc === '_') { pushText('&shy;'); i += 2; continue }
      // a backslash before a line break is AppKit/TextEdit's way of writing a
      // literal newline INSIDE a paragraph (Curiota uses it for every soft
      // line break) — it must become a <br>, not be dropped
      if (esc === '\n' || esc === '\r') {
        flush()
        pushMarkup('<br>')
        if (esc === '\r' && src[i + 2] === '\n') i += 3
        else i += 2
        continue
      }
      push(esc || ''); i += 2
      continue
    }

    if (ch === '{') {
      flush()
      stack.push({ state, para, emitted, skip: pendingSkip, ignoreText: false })
      pendingSkip = false
      i++
      continue
    }
    if (ch === '}') {
      flush()
      if (instrDepth >= 0 && stack.length === instrDepth) {
        instrDepth = -1
        if (instrKind === 'list') {
          pendingLabel = instrText.replace(/[\u0000-\u0020]/g, '')
        } else {
          const target = /HYPERLINK\s+"?([^"\s]+)"?/i.exec(instrText)
          pendingHref = target ? target[1] : ''
        }
      }
      const closesLink = resultDepth >= 0 && stack.length === resultDepth
      const g = stack.pop()
      if (g) {
        // close any tag the group opened, then restore the inherited formatting
        state = g.state
        para = g.para
        syncTags()
        emitted = g.emitted
      }
      if (closesLink) { pushMarkup('</a>'); resultDepth = -1 }
      i++
      continue
    }
    if (hexBuf.length) {
      // literal text between hex runs: flush bytes first
      flush()
    }
    // a bare CR/LF in the text stream is source formatting and is ignored
    // (only a backslash before it makes it a real line break)
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i += 2
      else i += 1
      continue
    }
    pushText(ch)
    i++
  }
  flush()
  while (lists.length) closeList()

  // Normalise the paragraph structure.
  // `\par` emits `</p><p>`, so the stream usually starts with a stray closer
  // and can end with an unclosed paragraph — rebuild a well-formed document.
  // NB: consecutive <br> are KEPT — they are the blank lines of the original.
  let html = out
    .replace(/<\/?p>\s*<\/?p>/g, (m) => (m.includes('</p>') ? '</p><p>' : '<p>'))
    .replace(/<p>\s*<\/p>/g, '')          // drop empty paragraphs
    .replace(/^(?:\s*<\/p>)+/, '')        // drop the leading closer
    .replace(/(?:<br\s*\/?>)+\s*<\/li>/g, '</li>')   // an item does not end in a break
    .replace(/<p>\s*$/, '')                // …that was opened for text that never came
  if (!html.trim()) return ''
  if (!/^<(p|ul|ol)\b/.test(html)) html = `<p>${html}`
  if (!/<\/(p|ul|ol)>$/.test(html)) html += '</p>'
  return html
}

/* ---------------- RTF → plain text ---------------- */

export function rtfToText(rtf) {
  const html = rtfToHtml(rtf)
  return html
    .replace(/<img[^>]*>/gi, '[图片]')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

/* ---------------- RTF → plain text (fast, no HTML) ---------------- */

export function rtfPlainText(rtf) {
  let s = String(rtf || '')
  s = s.replace(/\\pict[\s\S]*?\}\s*\}/g, ' [图片] ')
  s = s.replace(/\\par\b/g, '\n')
  s = s.replace(/\\line\b/g, '\n')
  s = s.replace(/\\tab\b/g, '\t')
  s = s.replace(/\\u(-?\d+)\??/g, (_, n) => {
    const v = parseInt(n, 10)
    return String.fromCharCode(v < 0 ? v + 65536 : v)
  })
  s = s.replace(/\\[a-zA-Z]+-?\d* ?/g, '')
  s = s.replace(/[{}]/g, '')
  return s.replace(/\n{2,}/g, '\n').trim()
}

/* ---------------- document title ---------------- */

/**
 * Read the title out of an RTF document's `\info` group.
 * Hex escapes are decoded with the document's code page (Word/Curiota CN use
 * cp936/GBK), so Chinese titles come back intact instead of mojibake.
 */
export function extractRtfTitle(rtf) {
  const src = String(rtf || '')
  const m = /\{\\title([^{}]*)\}/i.exec(src)
  if (!m) return ''
  const cp = /\\ansicpg(\d+)/i.exec(src)
  const n = cp ? parseInt(cp[1], 10) : 1252
  const codepage = n === 936 || n === 950 ? 'gbk' : n === 65001 ? 'utf-8' : 'windows-1252'
  const body = m[1]
  let out = ''
  let bytes = []
  const flush = () => {
    if (!bytes.length) return
    try { out += new TextDecoder(codepage).decode(Uint8Array.from(bytes)) }
    catch { out += new TextDecoder('windows-1252').decode(Uint8Array.from(bytes)) }
    bytes = []
  }
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') {
      // hex escape \'hh
      if (body[i + 1] === "'") {
        const h = body.substr(i + 2, 2)
        if (/^[0-9a-fA-F]{2}$/.test(h)) { bytes.push(parseInt(h, 16)); i += 3; continue }
      }
      // unicode escape \uN?
      const um = /^\\u(-?\d+)\??/.exec(body.slice(i))
      if (um) {
        let v = parseInt(um[1], 10)
        if (v < 0) v += 65536
        flush()
        out += String.fromCodePoint(v)
        i += um[0].length - 1
        continue
      }
      // any other control word carries no title text
      const cw = /^\\[a-zA-Z]+-?\d* ?/.exec(body.slice(i))
      if (cw) { i += cw[0].length - 1; continue }
      i++
      continue
    }
    flush()
    out += body[i]
  }
  flush()
  return out.replace(/[{}]/g, '').trim()
}

/* ---------------- repair: RTF source pasted as plain text ---------------- */
/**
 * Detect content that is a raw RTF byte stream whose escapes lost their
 * backslash — `'d2'bb'a1'a2` instead of `\'d2\'bb\'a1\'a2`. Such a blob is
 * really a GBK byte stream and is completely recoverable.
 *
 * The test must be STRICT: a lone apostrophe followed by two hex-ish letters
 * is ordinary text (`'default`, `'once`, `'celery`…), so the signature is a
 * long UNBROKEN run of escapes — which only a real byte stream produces.
 */
const MANGLED_RUN = /('[0-9a-fA-F]{2}){6,}/

export function looksLikeMangledRtf(text) {
  const s = String(text || '')
  if (!s) return false
  return MANGLED_RUN.test(s)
}

/**
 * Rebuild the lost `\'hh` escapes and re-parse the document, so content that
 * was pasted as raw RTF source comes back as readable text.
 * @param {string} input HTML or plain text holding the mangled stream
 * @returns {string|null} repaired HTML, or null when there is nothing to repair
 */
export function repairMangledRtf(input) {
  if (!looksLikeMangledRtf(input)) return null
  let body = htmlToText(String(input))
  // the '{\*destination' marker degraded to '*;name;' — drop the remainder
  body = body.replace(/^\s*\*+[;a-zA-Z]*\s*/, '')
  // restore the escaped bytes
  body = body.replace(/'(?=[0-9a-fA-F]{2})/g, "\\'")
  const rtf = `{\\rtf1\\ansi\\ansicpg936\\deff0\\viewkind4\\uc1\\pard\\plain ${body}\n}`
  const html = rtfToHtml(rtf)
  return html && html.replace(/<[^>]+>/g, '').trim() ? html : null
}

/* ---------------- formulas ---------------- */

/**
 * Replace the formula spans with their LaTeX source.
 *
 * A formula is stored as `<span class="math-tex" data-tex="…">…</span>`
 * where the content is the rendered KaTeX markup — a pile of spans that
 * would turn into noise in a plain text preview or in an RTF document.
 */
export function stripMathSpans(html) {
  const src = String(html || '')
  const open = /<span[^>]*class="[^"]*math-tex[^"]*"[^>]*>/i
  let out = ''
  let i = 0
  while (i < src.length) {
    const m = open.exec(src.slice(i))
    if (!m) { out += src.slice(i); break }
    const start = i + m.index
    out += src.slice(i, start)
    // the KaTeX output nests spans — the matching close tag has to be found
    // by counting them, a non-greedy regex would stop at the first one
    const tagRe = /<span\b[^>]*>|<\/span>/gi
    tagRe.lastIndex = start + m[0].length
    let depth = 1
    let end = -1
    let t
    while ((t = tagRe.exec(src)) !== null) {
      if (t[0].charAt(1) === '/') {
        depth--
        if (depth === 0) { end = t.index + t[0].length; break }
      } else depth++
    }
    if (end === -1) { out += src.slice(start); break }
    const tag = src.slice(start, start + m[0].length)
    const tex = (/data-tex="([^"]*)"/.exec(tag) || [])[1] || ''
    let decoded = tex
    try { decoded = decodeURIComponent(tex) } catch { /* keep the raw source */ }
    out += ` $${decoded}$ `
    i = end
  }
  return out
}

/* ---------------- HTML → plain text (previews) ---------------- */

/** the tags that end a line, exactly like the browser renders them */
const BLOCK_TAGS = new Set([
  'p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'pre', 'section', 'article', 'tr', 'td', 'th', 'ul', 'ol', 'table'
])

/**
 * HTML → plain text, keeping the note's LINE STRUCTURE.
 *
 * The old regex version collapsed every blank line (`\n{2,}` → `\n`), so an
 * empty paragraph was swallowed, while a `<br>` inside a block and the block
 * boundary together produced a line too many. This walks the markup and ends
 * a line exactly where the browser does:
 *   - `<br>`          → a line break
 *   - a block element → its content, then a line break
 *   - an empty block  → one empty line
 */
export function htmlToText(html) {
  // a formula becomes its LaTeX source; the caret helpers vanish
  // the spaces and line breaks inside code are content: they are shielded
  // from the whitespace collapse at the end (U+0001 = space, U+0002 = break)
  const src = stripMathSpans(String(html || ''))
    .replace(/[\u200B]/g, '')
    .replace(/(<pre\b[^>]*>)([\s\S]*?)(<\/pre\s*>)/gi, (_m, open, body, close) =>
      open + body.replace(/\t/g, '    ').replace(/[ \n\r]/g, (c) => (c === ' ' ? '\u0001' : '\u0002')) + close)
  const lines = []
  let cur = ''
  // "ended" is true while the current line has already been closed — a
  // block that ends right after a <br> must not add a second break
  let ended = false
  const addText = (s) => { cur += s; ended = false }
  const endLine = () => { lines.push(cur); cur = ''; ended = true }

  const tagRe = /<\s*(\/)?\s*([a-zA-Z][a-zA-Z0-9]*)([^>]*?)\/?\s*>/g
  let last = 0
  let m
  const pushText = (raw) => {
    if (!raw) return
    const text = decodeEntities(raw)
    // whitespace between two blocks is layout, not content
    if (ended && !text.trim()) return
    addText(text)
  }
  while ((m = tagRe.exec(src)) !== null) {
    pushText(src.slice(last, m.index))
    last = tagRe.lastIndex
    const closing = !!m[1]
    const tag = m[2].toLowerCase()
    if (tag === 'br') { endLine(); continue }
    if (tag === 'img') { addText('[图片]'); continue }
    // a rule separates the text with a blank line
    if (tag === 'hr') { if (!ended) endLine(); endLine(); continue }
    // a task checkbox keeps its markdown
    if (tag === 'input') {
      if (/type\s*=\s*"checkbox"/i.test(m[3] || '')) addText(/checked/i.test(m[3] || '') ? '[x] ' : '[ ] ')
      continue
    }
    if (BLOCK_TAGS.has(tag)) {
      if (closing) {
        // the block ends → the next content starts on a new line — unless the
        // block already ended with a <br>, which broke the line itself
        if (!ended) endLine()
      } else {
        // a block that opens while a line still collects text (a nested list
        // item) starts a line of its own; an empty block keeps its empty line
        if (cur !== '') endLine()
        ended = false
      }
    }
  }
  pushText(src.slice(last))
  if (cur !== '') lines.push(cur)

  return lines
    .join('\n')
    // the line breaks of a code block take part in what follows (so the
    // source formatting around them is trimmed too); its spaces stay
    // shielded (U+0001) from the collapse
    .replace(/\u0002/g, '\n')
    // collapse horizontal whitespace only; the line breaks stay
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    // no leading / trailing blank lines
    .replace(/^\n+/, '')
    .replace(/\n+$/, '')
    .replace(/\u0001/g, ' ')
}
