/**
 * Offline assertions for the RTF pipeline (src/shared/rtf.js).
 *   node scripts/test-rtf.mjs
 * On macOS the documents are also handed to `textutil` — the RTF engine of
 * TextEdit — so the checks cover what a real reader makes of them.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import {
  htmlToRtf, rtfToHtml, rtfToText, htmlToText,
  looksLikeMangledRtf, repairMangledRtf
} from '../src/shared/rtf.js'

let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  ok   ${name}`)
  } else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

console.log('RTF pipeline')

// --- HTML → RTF → text round trip -----------------------------------------
const html = '<p>第一行 <b>加粗</b></p><p>第二行 <i>斜体</i> <u>下划线</u></p>'
const rtf = htmlToRtf(html)
check('round trip keeps the text', rtfToText(rtf).includes('第一行'))
check('round trip keeps bold text', rtfToText(rtf).includes('加粗'))
check('astral chars survive', rtfToText(htmlToRtf('<p>🍅 番茄</p>')).includes('🍅'))

// --- \'hh escapes are decoded with the document code page ------------------
const gbk = `{\\rtf1\\ansi\\ansicpg936\\deff0\\pard\\plain \\'d2\\'bb\\'a1\\'a2}`
const gbkText = rtfToText(gbk)
check("GBK \\'hh escapes decode", gbkText.includes('一、'), JSON.stringify(gbkText))
check('no raw hex escapes leak', !/'d2'/.test(gbkText))

// --- \* destinations are ignored (but their \pict is not) ------------------
const dest = `{\\rtf1\\ansi{\\*\\textColor;\\'d2\\'bb}\\pard hello}`
check('\\* destination text is dropped', !rtfToText(dest).includes('*;'))
check('text after a \\* group survives', rtfToText(dest).includes('hello'))

const png = '89504e470d0a1a0a0000000d494844520000000100000001080600000001f15c4890000000a49444154789c636000000200010005fe02fea70000000049454e44ae426082'
const withPic = `{\\rtf1\\ansi{\\*\\shppict{\\pict\\pngblip\\picwgoal5760\n${png}\n}}\\pard hello\\par }`
const picHtml = rtfToHtml(withPic)
check('picture is extracted', /<img src="data:image\/png;base64,/.test(picHtml))
check('picture payload is not polluted', !/pngblip/.test(picHtml))
check('text after a picture survives', picHtml.includes('hello'))
const m = /<img src="data:image\/png;base64,([^"]+)"/.exec(picHtml)
check('picture bytes start with the PNG signature',
  !!m && Buffer.from(m[1], 'base64').subarray(0, 4).toString('hex') === '89504e47')

// --- line breaks ----------------------------------------------------------
// AppKit/Curiota write a soft line break as a backslash before the newline;
// a bare newline in the stream is only source formatting and must be ignored.
const breaks = `{\\rtf1\\ansi\\ansicpg936\\pard\\plain\\f0\\fs24\n\\cf2 line one\\\nline two\\\n\\pard\\partightenfactor0\n\\cf2 line three\\par }`
const breaksHtml = rtfToHtml(breaks)
check('escaped newlines become <br>', (breaksHtml.match(/<br>/g) || []).length === 2, breaksHtml)
check('bare newlines are not text', !breaksHtml.includes('\n'), JSON.stringify(breaksHtml))
check('text around the breaks survives', breaksHtml.includes('line one') && breaksHtml.includes('line three'))
const breaksRound = rtfToText(htmlToRtf(breaksHtml))
check('line breaks survive an RTF round trip', breaksRound.split('\n').length === 3, JSON.stringify(breaksRound))

// --- literal < > & in the text must be escaped ---------------------------
const markup = rtfToHtml('{\\rtf1\\ansi a < b & c > d}')
check('angle brackets are escaped', markup.includes('&lt;') && markup.includes('&gt;'), markup)
check('ampersand is escaped', markup.includes('&amp;'), markup)
check('escaped text survives a round trip',
  rtfToText(htmlToRtf(markup)).includes('a < b & c > d'), rtfToText(htmlToRtf(markup)))

// --- repair of content that was pasted as raw RTF source -------------------
const mangled = "<p>&nbsp; &nbsp;*;;textColor;\n\n\n'd2'bb'a1'a2'd7'f3'b2'e0'b5'bc'ba'bd</p>"
check('mangled RTF is detected', looksLikeMangledRtf(mangled))
check('clean text is not flagged', !looksLikeMangledRtf('<p>hello world</p>'))
// a lone apostrophe followed by hex-ish letters is ordinary prose/code
check("prose with apostrophes is not flagged",
  !looksLikeMangledRtf("<p>import { Table } from 'ant-design-vue' 'default' 'once'</p>"))
check("code text is not repaired",
  repairMangledRtf("<p>import { Table } from 'ant-design-vue'</p>") === null)
const repaired = repairMangledRtf(mangled)
check('mangled RTF is repaired', !!repaired)
check('repaired text is readable', htmlToText(repaired).includes('一、左侧导航'),
  JSON.stringify(htmlToText(repaired)))
check('htmlToText keeps <br> line breaks', htmlToText('<p>185号<br>默认用户名： root</p>') === '185号\n默认用户名： root',
  JSON.stringify(htmlToText('<p>185号<br>默认用户名： root</p>')))
check('htmlToText keeps block line breaks', htmlToText('<div>a</div><div>b</div><div>c</div>') === 'a\nb\nc',
  JSON.stringify(htmlToText('<div>a</div><div>b</div><div>c</div>')))
check('htmlToText still strips inline tags', htmlToText('<b>粗</b>体') === '粗体',
  JSON.stringify(htmlToText('<b>粗</b>体')))
check('repair leaves clean content alone', repairMangledRtf('<p>hello</p>') === null)

// --- the line structure (the copy-to-other-apps bug) ---
check('htmlToText keeps a blank line', htmlToText('<p>A<br>B</p><p><br></p><p>C</p>') === 'A\nB\n\nC',
  JSON.stringify(htmlToText('<p>A<br>B</p><p><br></p><p>C</p>')))
check('htmlToText adds no blank line', htmlToText('<p>A<br>B</p><p>C</p>') === 'A\nB\nC',
  JSON.stringify(htmlToText('<p>A<br>B</p><p>C</p>')))
check('htmlToText keeps two blank lines', htmlToText('<p>A</p><p><br></p><p><br></p><p>B</p>') === 'A\n\n\nB',
  JSON.stringify(htmlToText('<p>A</p><p><br></p><p><br></p><p>B</p>')))
check('htmlToText keeps an empty paragraph', htmlToText('<p>A</p><p></p><p>B</p>') === 'A\n\nB',
  JSON.stringify(htmlToText('<p>A</p><p></p><p>B</p>')))

// --- the markdown blocks in plain text ---
check('htmlToText drops the zero-width caret helper', htmlToText('<div>a\u200Bb</div>') === 'ab',
  JSON.stringify(htmlToText('<div>a\u200Bb</div>')))
check('htmlToText keeps a task checkbox as markdown',
  htmlToText('<div><span class="md-task"><input type="checkbox"></span>待办</div>') === '[ ] 待办',
  JSON.stringify(htmlToText('<div><span class="md-task"><input type="checkbox"></span>待办</div>')))
check('htmlToText keeps a ticked checkbox',
  htmlToText('<div><span class="md-task"><input type="checkbox" checked></span>完成</div>') === '[x] 完成',
  JSON.stringify(htmlToText('<div><span class="md-task"><input type="checkbox" checked></span>完成</div>')))
check('htmlToText separates at a rule', htmlToText('<div>上</div><hr><div>下</div>') === '上\n\n下',
  JSON.stringify(htmlToText('<div>上</div><hr><div>下</div>')))
check('htmlToText keeps the indentation of code',
  htmlToText('<pre>def f():</pre><pre>    return 1</pre>') === 'def f():\n    return 1',
  JSON.stringify(htmlToText('<pre>def f():</pre><pre>    return 1</pre>')))
check('htmlToText keeps the line breaks inside a code block',
  htmlToText('<pre>def f():\n    return 1\n</pre>') === 'def f():\n    return 1',
  JSON.stringify(htmlToText('<pre>def f():\n    return 1\n</pre>')))
check('htmlToText keeps a heading on its own line', htmlToText('<h1>标题</h1><div>正文</div>') === '标题\n正文',
  JSON.stringify(htmlToText('<h1>标题</h1><div>正文</div>')))
check('htmlToText lists nested items on their own lines',
  htmlToText('<ul><li>外<ul><li>内</li></ul></li></ul>') === '外\n内',
  JSON.stringify(htmlToText('<ul><li>外<ul><li>内</li></ul></li></ul>')))

// --- the colour and the size survive the RTF document ---
const styled = htmlToRtf('<p><span style="color: rgb(216, 79, 53); font-size: 20px;">红</span></p>')
check('the RTF keeps the colour table', styled.includes('\\colortbl') && styled.includes('\\red216'),
  styled.slice(0, 200))
check('the RTF keeps the font size', styled.includes('\\fs40 '), styled.slice(styled.indexOf('\\viewkind')))
// the colour index the text refers to must be the red one in the table
{
  const table = styled.slice(styled.indexOf('\\colortbl'), styled.indexOf('\\viewkind'))
  const entries = table.slice(table.indexOf(';') + 1).split(';').filter((x) => /\\red/.test(x))
  const used = /\\cf(\d+) /.exec(styled.slice(styled.indexOf('\\viewkind')))
  const entry = used ? entries[Number(used[1]) - 1] || '' : ''
  check('the text refers to its colour in the table', /\\red216\\green79\\blue53/.test(entry),
    `${used?.[0]} → ${entry}`)
}

// --- the character formatting really spans its text ------------------------
// (the first version wrote closed groups — {\b} — so nothing was ever bold)
const body = (doc) => doc.slice(doc.indexOf('\\viewkind'))
/** `text` the way the document writes it (every non-ASCII char is a \uN?) */
const u = (text) => [...text].map((ch) => {
  const v = ch.codePointAt(0)
  return v < 128 ? ch : `\\u${v > 32767 ? v - 65536 : v}?`
}).join('')
check('bold spans its text', body(htmlToRtf('<div><b>加粗</b>后</div>')).includes(`{\\b ${u('加粗')}}`),
  body(htmlToRtf('<div><b>加粗</b>后</div>')))
check('no formatting group is closed right away', !/\{\\(b|i|ul|strike|cf\d+|fs\d+) \}/.test(body(styled)), body(styled))
check('a control word is delimited before a digit', body(htmlToRtf('<div><b>5</b>后</div>')).includes('{\\b 5}'),
  body(htmlToRtf('<div><b>5</b>后</div>')))
check('the document is balanced', (htmlToRtf('<div><b><i>x</i></b><mark>y</mark><a href="https://a.b">z</a></div>')
  .match(/{/g) || []).length === (htmlToRtf('<div><b><i>x</i></b><mark>y</mark><a href="https://a.b">z</a></div>')
  .match(/}/g) || []).length)
check('strike spans its text', body(htmlToRtf('<div><s>删</s></div>')).includes(`{\\strike ${u('删')}}`),
  body(htmlToRtf('<div><s>删</s></div>')))
check('the zero-width caret helper is not written', !htmlToRtf('<div>a\u200Bb</div>').includes('\u200B'))

// --- the markdown blocks in the RTF document ---
const headingDoc = htmlToRtf('<h1>标题一</h1><div>正文</div>')
check('a heading is bold and larger', headingDoc.includes('\\pard\\plain\\f0\\fs32\\sb160\\sa80\\b\\sa0\n'), body(headingDoc))
check('the paragraph after a heading is plain again', /\\pard\\plain\\f0\\fs22\\sa0\n/.test(headingDoc), body(headingDoc))
const bulletDoc = htmlToRtf('<ul><li>一</li><li>二</li></ul>')
check('a bullet list is defined in the list table', /\\\*\\listtable\{.*\\levelnfc23.*\\listid1\}/.test(bulletDoc))
check('a bullet list is referenced by its items', (bulletDoc.match(/\\ls1\\ilvl0/g) || []).length === 2, body(bulletDoc))
check('a bullet-only document carries its list table', bulletDoc.includes('\\listoverridetable'))
check('a bullet has its marker', body(bulletDoc).includes('{\\listtext \\u8226?\\tab}'))
const numberDoc = htmlToRtf('<ol><li>甲</li><li>乙</li></ol><ol><li>丙</li></ol>')
check('numbered items carry their number',
  ['{\\listtext 1.\\tab}', '{\\listtext 2.\\tab}'].every((x) => body(numberDoc).includes(x)), body(numberDoc))
check('every numbered list is a list of its own', numberDoc.includes('\\ls3\\ilvl0') &&
  (body(numberDoc).match(/\{\\listtext 1\.\\tab\}/g) || []).length === 2, body(numberDoc))
const nestedDoc = htmlToRtf('<ul><li>外<ul><li>内</li></ul></li></ul>')
check('a nested item sits one level deeper', /\\ls1\\ilvl1/.test(nestedDoc) && body(nestedDoc).includes('\\u9702?'), body(nestedDoc))
const taskDoc = htmlToRtf('<div><span class="md-task"><input type="checkbox"></span>待办</div><div><span class="md-task"><input type="checkbox" checked></span>完成</div>')
check('a task line hangs under its checkbox', /\\tx240\\li360\\fi-360/.test(taskDoc), body(taskDoc))
check('an open and a ticked checkbox differ', body(taskDoc).includes('\\u9744?') && body(taskDoc).includes('\\u9745?'))
check('a task line has no bullet', !body(taskDoc).includes('\\listtext'))
const quoteDoc = htmlToRtf('<blockquote>引用一<br>引用二</blockquote><div>正文</div>')
check('a quote is indented and ruled', quoteDoc.includes('\\li720\\ri180\\brdrl') && body(quoteDoc).includes(`${u('引用一')}\\line `),
  body(quoteDoc))
check('the quote ends before the next paragraph',
  body(quoteDoc).includes(`${u('引用二')}\\par\n\\pard\\plain\\f0\\fs22\\sa0\n${u('正文')}`), body(quoteDoc))
const codeDoc = htmlToRtf('<pre>def f():</pre><pre>    return 1</pre>')
check('a code block is monospaced and shaded', /\\f2\\fs18[^\n]*\\cbpat2/.test(codeDoc), body(codeDoc))
check('code keeps its indentation', body(codeDoc).includes('    return 1'), body(codeDoc))
// the editor keeps a code block in one <pre> — its lines are joined with a break
const codeOne = htmlToRtf('<pre>def f():<br>    return 1</pre>')
check('a code block of one element is shaded too', /\\f2\\fs18[^\n]*\\cbpat2/.test(codeOne), body(codeOne))
check('its lines share one shaded paragraph', body(codeOne).includes('def f():\\line     return 1'), body(codeOne))
check('the plain text keeps the lines of a code block',
  htmlToText('<pre>def f():<br>    return 1</pre>') === 'def f():\n    return 1',
  JSON.stringify(htmlToText('<pre>def f():<br>    return 1</pre>')))
const ruleDoc = htmlToRtf('<div>上</div><hr><div>下</div>')
check('a rule is a bordered paragraph', body(ruleDoc).includes('{\\pard\\brdrb\\brdrs'), body(ruleDoc))
check('the text after a rule is its own paragraph',
  body(ruleDoc).includes(`\\par}\n\\pard\\plain\\f0\\fs22\\sa0\n${u('下')}`), body(ruleDoc))
const linkDoc = htmlToRtf('<div><a href="https://example.com">链接</a></div>')
check('a link is a hyperlink field', body(linkDoc).includes('{\\field{\\*\\fldinst{HYPERLINK "https://example.com"}}{\\fldrslt{\\ul\\cf3 '), body(linkDoc))
const markDoc = htmlToRtf('<div><mark>高亮</mark></div>')
check('highlight is written for Word and TextEdit', body(markDoc).includes('{\\highlight1\\cb1 '), body(markDoc));
['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x'].forEach((href) => {
  const doc = body(htmlToRtf(`<div><a href="${href}">x</a></div>`))
  check(`a ${href.split(':')[0]}: link is not a hyperlink field`, !doc.includes('HYPERLINK'))
})
const tableDoc = htmlToRtf('<table><tr><th>甲</th><th>乙</th></tr><tr><td><b>2</b>3</td></tr></table>')
check('a table has its rows and cells', (tableDoc.match(/\\trowd/g) || []).length === 2 && (tableDoc.match(/\\cell\n/g) || []).length === 3,
  body(tableDoc))
check('a bold cell keeps a text that starts with a digit', body(tableDoc).includes('{\\b 2}3\\cell'))
const afterList = htmlToRtf('<ul><li>一</li></ul>后')
check('text after a list starts a new paragraph',
  body(afterList).includes(`${u('一')}\\par\n\\pard\\plain\\f0\\fs22\\sa0\n${u('后')}`), body(afterList))

// --- reading a document back ------------------------------------------------
check('bold / italic survive a round trip as tags',
  rtfToHtml(htmlToRtf('<div><b>加粗</b>普通<i>斜体</i></div>')) === '<p><b>加粗</b>普通<i>斜体</i></p>',
  rtfToHtml(htmlToRtf('<div><b>加粗</b>普通<i>斜体</i></div>')))
check('a heading is bold for exactly its own line',
  rtfToHtml(headingDoc) === '<p><b>标题一</b></p><p>正文</p>', rtfToHtml(headingDoc))
check('a group closes the tag it opened (Word / Pages paste)',
  rtfToHtml('{\\rtf1\\ansi\\pard plain {\\b bold} after {\\i\\ul both} end}') === '<p>plain <b>bold</b> after <i><u>both</u></i> end</p>',
  rtfToHtml('{\\rtf1\\ansi\\pard plain {\\b bold} after {\\i\\ul both} end}'))
check('a link survives a round trip',
  rtfToHtml(linkDoc) === '<p><a href="https://example.com"><u>链接</u></a></p>', rtfToHtml(linkDoc));
check('a bullet and a numbered item are read back as items',
  rtfToHtml(htmlToRtf('<ul><li>一</li></ul><ol><li>甲</li></ol>')) === '<ul><li>一</li></ul><ol><li>甲</li></ol>',
  rtfToHtml(htmlToRtf('<ul><li>一</li></ul><ol><li>甲</li></ol>')))
check('lists survive a round trip with their nesting',
  rtfToHtml(htmlToRtf('<ul><li>外<ul><li>内</li></ul></li></ul><ol><li>再一</li><li>又</li></ol>')) ===
    '<ul><li>外<ul><li>内</li></ul></li></ul><ol><li>再一</li><li>又</li></ol>',
  rtfToHtml(htmlToRtf('<ul><li>外<ul><li>内</li></ul></li></ul><ol><li>再一</li><li>又</li></ol>')))
check('text after a list leaves the list', rtfToHtml(afterList) === '<ul><li>一</li></ul><p>后</p>', rtfToHtml(afterList))
check('text before and after a list stays out of it',
  rtfToHtml(htmlToRtf('<div>前</div><ul><li>一</li></ul><div>后</div>')) === '<p>前</p><ul><li>一</li></ul><p>后</p>',
  rtfToHtml(htmlToRtf('<div>前</div><ul><li>一</li></ul><div>后</div>')))
check('text after a quote is its own paragraph', rtfToHtml(quoteDoc) === '<p>引用一<br>引用二</p><p>正文</p>', rtfToHtml(quoteDoc))
// the way TextEdit writes a list: every item is a \pard with \ls / \ilvl and
// a {\listtext} group, the lines end in a backslash-newline
const cocoaList = '{\\rtf1\\ansi{\\*\\listtable{\\list\\listtemplateid1\\listhybrid{\\listlevel\\levelnfc23\\levelnfcn23{\\leveltext\\leveltemplateid1\\\'01\\uc0\\u8226 ;}{\\levelnumbers;}\\fi-360\\li720 }{\\listname ;}\\listid1}}' +
  '{\\*\\listoverridetable{\\listoverride\\listid1\\listoverridecount0\\ls1}}' +
  '\\pard intro\\\n\\pard\\li720\\fi-720\n\\ls1\\ilvl0 {\\listtext\t\\uc0\\u8226 \t}one\\\n\\pard\\li1440\\fi-720\n\\ls1\\ilvl1 {\\listtext\t\\uc0\\u9702 \t}two\\\n\\pard after}'
check('a TextEdit list is read as a list', rtfToHtml(cocoaList) === '<p>intro</p><ul><li>one<ul><li>two</li></ul></li></ul><p>after</p>',
  rtfToHtml(cocoaList))
check('a list marker of an unknown list is kept as text',
  rtfToHtml('{\\rtf1\\ansi\\pard{\\listtext \\u8226 ?\\tab}one\\par {\\listtext 2.\\tab}two}') === '<p>•&nbsp;&nbsp;one</p><p>2.&nbsp;&nbsp;two</p>',
  rtfToHtml('{\\rtf1\\ansi\\pard{\\listtext \\u8226 ?\\tab}one\\par {\\listtext 2.\\tab}two}'))
check('table cells are kept apart when read',
  rtfToHtml(tableDoc) === '<p><b>甲&nbsp;&nbsp;&nbsp;</b><b>乙&nbsp;&nbsp;&nbsp;</b></p><p><b>2</b>3&nbsp;&nbsp;&nbsp;</p>',
  rtfToHtml(tableDoc))

// --- the formulas fall back to their LaTeX source ---
const mathHtml = '<p>公式：<span class="math-tex" data-tex="x^2 + y^2 = z^2">' +
  '<span class="katex"><span class="katex-html"><span class="mord">x</span>' +
  '<span class="msup">2</span></span><span class="katex-mathml"><math><mi>x</mi></math>' +
  '</span></span></span> 结束</p>'
check('the formula falls back to its source', htmlToText(mathHtml) === '公式： $x^2 + y^2 = z^2$ 结束',
  JSON.stringify(htmlToText(mathHtml)))
const mathRtf = htmlToRtf(mathHtml)
check('the RTF keeps the formula source', mathRtf.includes('x^2 + y^2 = z^2'), mathRtf.slice(0, 200))
check('the RTF drops the KaTeX markup', !mathRtf.includes('katex'), mathRtf.slice(0, 200))

// --- what a real RTF reader makes of the document (TextEdit's engine) ------
if (process.platform === 'darwin' && fs.existsSync('/usr/bin/textutil')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tomatodo-rtf-'))
  const read = (doc) => {
    const file = path.join(dir, 'note.rtf')
    const out = path.join(dir, 'note.html')
    fs.writeFileSync(file, doc)
    execFileSync('textutil', ['-convert', 'html', '-output', out, file])
    return fs.readFileSync(out, 'utf8')
  }
  /** the CSS of the span / paragraph that wraps `text` */
  const styleOf = (page, text) => {
    const literal = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const wrap = new RegExp(`<(?:span|p|li) [^>]*class="([\\w-]+)"[^>]*>${literal}<\\/`).exec(page)
    const decl = wrap && new RegExp(`\\.${wrap[1]}\\s*\\{([^}]*)\\}`).exec(page)
    return decl ? decl[1] : ''
  }
  const page = read(htmlToRtf([
    '<h1>标题一</h1>',
    '<div>普通 <b>加粗</b> <i>斜体</i> <u>下划线</u> <s>删除线</s> <mark>高亮</mark> <a href="https://example.com">链接</a> <b>5</b>6</div>',
    '<div><span style="color: rgb(216, 79, 53);">红色</span> <span style="font-size: 20px;">大字</span> <b><i>粗斜</i></b>后</div>',
    '<ul><li>一项</li><li>外<ul><li>内</li></ul></li></ul><ol><li>第一</li><li>第二</li></ol>',
    '<div><span class="md-task"><input type="checkbox"></span>待办</div><div><span class="md-task"><input type="checkbox" checked></span>完成</div>',
    '<pre>def f():</pre><pre>    return 1</pre>',
    '<div>上</div><hr><div>下</div>',
    '<table><tr><th>甲</th></tr><tr><td><b>2</b>3</td></tr></table>'
  ].join('')))
  const flat = page.replace(/&nbsp;|\u00a0/g, ' ').replace(/<[^>]+>/g, '')
  check('TextEdit shows the bold', /<b>加粗<\/b>/.test(page), flat.slice(0, 200))
  check('TextEdit shows the italic', /<i>斜体<\/i>/.test(page))
  check('TextEdit shows bold text that starts with a digit', /<b>5<\/b>6/.test(page))
  check('TextEdit shows bold + italic and ends them', /<b><i>粗斜<\/i><\/b>后/.test(page))
  check('TextEdit underlines', /underline/.test(styleOf(page, '下划线')), styleOf(page, '下划线'))
  check('TextEdit strikes through', /line-through/.test(styleOf(page, '删除线')), styleOf(page, '删除线'))
  check('TextEdit highlights', /background-color: #ffdc00/i.test(styleOf(page, '高亮')), styleOf(page, '高亮'))
  check('TextEdit keeps the link', /<a href="https:\/\/example\.com">(?:<[^>]+>)*链接/.test(page))
  check('TextEdit keeps the colour', /color: #d84f35/i.test(styleOf(page, '红色')), styleOf(page, '红色'))
  check('TextEdit keeps the size', /font: 20\.0px/.test(styleOf(page, '大字')), styleOf(page, '大字'))
  check('TextEdit makes the heading larger with space above', /margin: 8\.0px[^}]*font: 16\.0px/.test(page) && /<b>标题一<\/b>/.test(page))
  check('TextEdit shows bullet items', /<li[^>]*>一项<\/li>/.test(page))
  check('TextEdit nests the inner list', /<li[^>]*>外<\/li>\s*<ul>\s*<li[^>]*>内<\/li>/.test(page))
  check('TextEdit shows numbered items', /<li[^>]*>第一<\/li>/.test(page) && /<li[^>]*>第二<\/li>/.test(page))
  check('TextEdit shows the checkboxes', /☐<[^>]+>[^<]*<\/span>待办/.test(page) && /☑<[^>]+>[^<]*<\/span>完成/.test(page))
  check('TextEdit shades the code block', /background-color: #f3f3f3/i.test(styleOf(page, 'def f():')), styleOf(page, 'def f():'))
  check('TextEdit keeps the indentation of the code', /def f\(\):\r?\n {4}return 1/.test(flat), JSON.stringify(flat.slice(flat.indexOf('def'), flat.indexOf('def') + 30)))
  check('TextEdit keeps a paragraph for the rule', /上<\/p>\s*<p[^>]*>(?:<br>)?<\/p>\s*<p[^>]*>下/.test(page))
  check('TextEdit shows the table', /<table/.test(page) && /<td[^>]*>\s*<p[^>]*><b>2<\/b>3/.test(page))
  check('TextEdit shows the cell header bold', /<p[^>]*><b>甲<\/b>/.test(page))
  fs.rmSync(dir, { recursive: true, force: true })
} else {
  console.log('  --   textutil checks skipped (macOS only)')
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed')
process.exit(failed ? 1 : 0)
