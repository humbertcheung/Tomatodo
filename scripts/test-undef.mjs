/**
 * No identifier without a declaration — in every script of src/.
 *
 * A bundler does not look: a variable that is read but never declared
 * (`line` where `blockEl` was meant) goes through the build, and the function
 * throws the first time that line runs. The TypeScript checker reads
 * JavaScript as it is (no types needed) and reports exactly those names.
 *
 *   node scripts/test-undef.mjs [directory]   (default: this repository)
 */
import { globSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import ts from 'typescript'

const here = fileURLToPath(new URL('..', import.meta.url))
const root = path.resolve(process.argv[2] || here)
const files = globSync('src/**/*.{js,mjs}', { cwd: root }).map((f) => path.join(root, f))

/** what the bundler puts in place at build time (electron.vite.config.mjs → define) */
let defines = []
try {
  const config = readFileSync(path.join(root, 'electron.vite.config.mjs'), 'utf8')
  defines = [...config.matchAll(/(__[A-Z0-9_]+__)\s*:/g)].map((m) => m[1])
} catch { /* no config: nothing is injected */ }

const started = Date.now()
const program = ts.createProgram(files, {
  allowJs: true,
  checkJs: true,
  noEmit: true,
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
  skipLibCheck: true
})
/** "Cannot find name 'x'." — with and without a suggestion */
const UNDECLARED = new Set([2304, 2552])

const found = ts.getPreEmitDiagnostics(program)
  .filter((d) => UNDECLARED.has(d.code))
  .map((d) => ({ d, text: ts.flattenDiagnosticMessageText(d.messageText, ' ') }))
  .filter(({ text }) => !defines.some((name) => text.includes(`'${name}'`)))
  .map(({ d }) => {
    const at = d.file ? path.relative(root, d.file.fileName) + ':' + (d.file.getLineAndCharacterOfPosition(d.start).line + 1) : '?'
    return `  ${at}  ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`
  })

console.log(`undeclared names — ${files.length} file(s), ${((Date.now() - started) / 1000).toFixed(1)} s`)
if (found.length) {
  console.log(found.join('\n'))
  console.log(`\n${found.length} name(s) used without a declaration`)
  process.exit(1)
}
console.log('  ok   every name is declared')
