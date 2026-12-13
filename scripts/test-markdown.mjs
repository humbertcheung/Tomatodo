/**
 * Offline assertions for the saved markup of the note editors
 * (src/renderer/src/lib/flatten-html.js).
 *   node scripts/test-markdown.mjs
 */
import { flattenWrappers } from '../src/renderer/src/lib/flatten-html.js'

let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  ok   ${name}`)
  } else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

console.log('note markup')

// --- wrapper <div>s are dropped, nothing else is touched ---------------------
// a paragraph, then the block inside a div of its own: both wrappers go
const wrap = (inner) => `<div><p>x</p><div>${inner}</div></div>`
check('a list alone in a div is set free', flattenWrappers(wrap('<ul><li>a</li></ul>')) === '<p>x</p><ul><li>a</li></ul>',
  flattenWrappers(wrap('<ul><li>a</li></ul>')))
check('a heading alone in a div is set free', flattenWrappers(wrap('<h2>t</h2>')) === '<p>x</p><h2>t</h2>',
  flattenWrappers(wrap('<h2>t</h2>')))
check('a quote / code / table / rule alone in a div are set free',
  ['<blockquote>q</blockquote>', '<pre>c</pre>', '<table><tr><td>1</td></tr></table>', '<hr>']
    .every((inner) => flattenWrappers(wrap(inner)) === `<p>x</p>${inner}`))
check('nested wrappers collapse in one go',
  flattenWrappers('<div><div><div><ul><li>a</li></ul></div></div></div>') === '<ul><li>a</li></ul>',
  flattenWrappers('<div><div><div><ul><li>a</li></ul></div></div></div>'))
check('a chain of blocks ends up side by side',
  flattenWrappers('<div><ul><li>a</li></ul><div><ol><li>b</li></ol><div>c</div></div></div>') ===
    '<ul><li>a</li></ul><ol><li>b</li></ol><div>c</div>',
  flattenWrappers('<div><ul><li>a</li></ul><div><ol><li>b</li></ol><div>c</div></div></div>'))
check('the shape the editing engine produces after a list is flattened',
  flattenWrappers('<h1>T</h1><div><ul><li>a</li><li><span class="md-task" contenteditable="false"><input type="checkbox"></span>b</li></ul>' +
    '<div><blockquote>q</blockquote><div><h3>t</h3></div></div></div><div>tail</div>') ===
    '<h1>T</h1><ul><li>a</li><li><span class="md-task" contenteditable="false"><input type="checkbox"></span>b</li></ul>' +
    '<blockquote>q</blockquote><h3>t</h3><div>tail</div>')

// --- what must stay -----------------------------------------------------------
check('text around the blocks keeps its div', flattenWrappers('<div>text<ul><li>a</li></ul>more</div>') === '<div>text<ul><li>a</li></ul>more</div>',
  flattenWrappers('<div>text<ul><li>a</li></ul>more</div>'))
check('an empty line keeps its div (a blank line of the note)', flattenWrappers('<div><br></div>') === '<div><br></div>')
check('a blank line between blocks is kept',
  flattenWrappers('<div>a</div><div><br></div><div><ul><li>a</li></ul></div>') === '<div>a</div><div><br></div><ul><li>a</li></ul>',
  flattenWrappers('<div>a</div><div><br></div><div><ul><li>a</li></ul></div>'))
check('a div with a style is kept (it carries formatting)',
  flattenWrappers('<div style="color:red"><ul><li>a</li></ul></div>') === '<div style="color:red"><ul><li>a</li></ul></div>')
check('a div with a class is kept', flattenWrappers('<div class="x"><ul><li>a</li></ul></div>') === '<div class="x"><ul><li>a</li></ul></div>')
check('an empty div is kept', flattenWrappers('<div><div></div><ul><li>a</li></ul></div>') === '<div></div><ul><li>a</li></ul>',
  flattenWrappers('<div><div></div><ul><li>a</li></ul></div>'))
check('inline content keeps the div', flattenWrappers('<div><ul><li>a</li></ul><b>x</b></div>') === '<div><ul><li>a</li></ul><b>x</b></div>')
check('an image inside keeps the div', flattenWrappers('<div><ul><li>a</li></ul><img src="x"></div>') === '<div><ul><li>a</li></ul><img src="x"></div>')
check('a paragraph with text inside keeps the outer div (its child is text, the p is not alone)',
  flattenWrappers('<div><p>text</p></div>') === '<p>text</p>')
check('a nested list inside an item stays inside it',
  flattenWrappers('<ul><li>外<div><ul><li>内</li></ul></div></li></ul>') === '<ul><li>外<ul><li>内</li></ul></li></ul>',
  flattenWrappers('<ul><li>外<div><ul><li>内</li></ul></div></li></ul>'))

// --- markup that is not what it seems is left alone ---------------------------
check('unbalanced markup is left alone', flattenWrappers('<div><ul><li>a</li><div><p>b</p></div>') === '<div><ul><li>a</li><div><p>b</p></div>')
const katex = '<div><p>公式<span class="math-tex" contenteditable="false"><span class="katex"><span class="katex-mathml"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mi>x</mi></mrow>' +
  '<annotation encoding="application/x-tex">x</annotation></semantics></math></span><span class="katex-html" aria-hidden="true"><span class="base"><span class="mord mathnormal">x</span></span></span></span></span>后</p><ul><li>a</li></ul></div>'
check('a formula in the note does not stop the flattening', flattenWrappers(katex) === katex.replace('<div>', '').replace(/<\/div>$/, ''),
  flattenWrappers(katex).slice(0, 120))
check('a self-closing tag (an icon) does not stop the flattening',
  flattenWrappers('<div><p><svg width="1" height="1"><path d="M0 0"/></svg>t</p><ul><li>a</li></ul></div>') ===
    '<p><svg width="1" height="1"><path d="M0 0"/></svg>t</p><ul><li>a</li></ul>',
  flattenWrappers('<div><p><svg width="1" height="1"><path d="M0 0"/></svg>t</p><ul><li>a</li></ul></div>'))
check('a ">" inside an attribute does not confuse it',
  flattenWrappers('<div><p title="a > b">t</p><ul><li>a</li></ul></div>') === '<p title="a > b">t</p><ul><li>a</li></ul>',
  flattenWrappers('<div><p title="a > b">t</p><ul><li>a</li></ul></div>'))
check('a note without wrappers comes back unchanged',
  flattenWrappers('<div>a<br>b</div><div><b>c</b></div>') === '<div>a<br>b</div><div><b>c</b></div>')
check('empty input', flattenWrappers('') === '' && flattenWrappers(null) === '')
check('layout whitespace around the blocks goes with the wrapper',
  flattenWrappers('<div>\n<ul><li>a</li></ul>\n<ol><li>b</li></ol>\n</div>').replace(/\s+/g, '') === '<ul><li>a</li></ul><ol><li>b</li></ol>',
  JSON.stringify(flattenWrappers('<div>\n<ul><li>a</li></ul>\n<ol><li>b</li></ol>\n</div>')))

// --- it is idempotent and linear ---------------------------------------------
const once = flattenWrappers(katex)
check('flattening twice changes nothing more', flattenWrappers(once) === once)
{
  const big = Array.from({ length: 4000 }, (_, i) => (i % 7 === 0 ? '<div>' : '') + `<div>line ${i} <b>x</b></div>`).join('') + '</div>'.repeat(572)
  const t0 = Date.now()
  const out = flattenWrappers(big)
  const ms = Date.now() - t0
  check('a long note is flattened quickly', ms < 1500, `${ms} ms`)
  check('the long note keeps its lines', (out.match(/<div>line \d+ <b>x<\/b><\/div>/g) || []).length === 4000)
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed')
process.exit(failed ? 1 : 0)
