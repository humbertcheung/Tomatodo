/**
 * Speech for the note editors — dictation and read-aloud on top of the main
 * process' 讯飞 clients (src/main/speech.js). The keys never come here: the
 * renderer hands over microphone frames and gets text back, or hands over
 * text and gets audio.
 *
 *   dictation   the microphone is open only while the button is on. What the
 *               service has recognised so far is shown as a draft right
 *               where the caret is; the final text replaces it in one undo
 *               step.
 *   read aloud  the selected text is read, or the whole note when nothing
 *               is selected. The audio is scheduled as it streams in, so
 *               the reading starts with the first chunk; the sentence being
 *               read is highlighted (placed by its share of the audio).
 */
import { reactive } from 'vue'
import { state, toast } from '../store'
import { t } from '../i18n'

const SAMPLE_RATE = 16000
const FRAME_BYTES = 1280                    // one dictation frame = 40 ms
const DICTATION_LIMIT = 10 * 60 * 1000      // a microphone must not stay open by accident
const REQUEST_BYTES = 7000                  // the service takes 8000 bytes of text per call
const CHARS_PER_SECOND = 4.5                // until a request's audio is complete
const BLOCK = new Set(['DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'PRE', 'UL', 'OL', 'TR', 'TD', 'TH'])
const HIGHLIGHT = 'speech-read'

/** one dictation / one reading at a time — every editor shares this state */
export const speech = reactive({
  configured: false,     // one of the two services has keys
  iatConfigured: false,  // the recognition (语音输入) has keys
  ttsConfigured: false,  // the synthesis (朗读) has keys
  voices: [],
  listening: false,
  listener: null,        // the editor that owns the dictation
  level: 0,              // how loud the microphone is (0..1)
  seconds: 0,            // how long the microphone has been open
  finalizing: false,     // the microphone is off, the last words are on their way
  speaking: false,
  loading: false,        // the first audio has not arrived yet
  reader: null,          // the editor being read
  progress: 0,           // 0..1 through the text
  chunk: 0,              // the sentence being read
  chunks: 0              // how many sentences there are
})

/** ask the main process which of the two services are ready (it is the only
 *  one that knows the keys) */
export async function refreshSpeechStatus() {
  if (!window.api?.speech) return
  try {
    const s = await window.api.speech.status()
    speech.iatConfigured = !!s.iat
    speech.ttsConfigured = !!s.tts
    speech.configured = !!(s.iat || s.tts)
    speech.voices = Array.isArray(s.voices) ? s.voices : []
  } catch { /* stays as it is */ }
}

/** call once at start */
export function initSpeech() {
  if (!window.api?.speech) return
  refreshSpeechStatus()
  window.api.speech.onIatEvent(onDictationEvent)
  window.api.speech.onTtsEvent(onTtsEvent)
}

/** what a service failure means for the user */
export function speechErrorMessage(err) {
  switch (err?.code) {
    case 'NOT_CONFIGURED': return t('speech.errNotConfigured')
    case 'TIMEOUT': return t('speech.errTimeout')
    case 'NETWORK': return t('speech.errNetwork')
    case 'XFYUN_HANDSHAKE':
    case 'XFYUN_10005': return t('speech.errAuth')
    case 'XFYUN_11200': return t('speech.errLicense')
    case 'XFYUN_11201': return t('speech.errQuota')
    case 'XFYUN_11202':
    case 'XFYUN_11203': return t('speech.errBusy')
    default: return t('speech.errGeneric', { code: String(err?.code ?? '').replace('XFYUN_', '') })
  }
}

/* ------------------------------------------------------------------ */
/* dictation                                                           */
/* ------------------------------------------------------------------ */

let mic = null

/** the microphone button */
export async function toggleDictation(target) {
  if (speech.listening) {
    await stopDictation()
    return
  }
  await startDictation(target)
}

/** a plain input or textarea (the quick capture) — not an editor */
function isField(el) {
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')
}

async function startDictation(target) {
  if (!target || !window.api?.speech) return
  if (!speech.iatConfigured) {
    toast(t('speech.errNoRecognitionKeys'))
    return
  }
  // nobody talks over a reading
  stopSpeech()
  // the text lands where the caret is — or at the end of the note
  target.focus()
  let anchor = null
  if (isField(target)) {
    // an input has no ranges: the caret is a position in its text
    const start = target.selectionStart ?? target.value.length
    const end = target.selectionEnd ?? start
    anchor = { start, end }
  } else {
    const sel = window.getSelection()
    if (!sel.rangeCount || !target.contains(sel.anchorNode)) {
      const last = document.createRange()
      last.selectNodeContents(target)
      last.collapse(false)
      sel.removeAllRanges()
      sel.addRange(last)
    }
    const range = sel.getRangeAt(0).cloneRange()
    range.collapse(true)
    anchor = range
  }

  if (!navigator.mediaDevices?.getUserMedia) {
    toast(t('speech.noMicrophone'))
    return
  }
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, sampleRate: SAMPLE_RATE, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    })
  } catch (e) {
    // NotAllowedError: macOS turned it down — the permission lives in the system settings
    if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError' || e?.name === 'PermissionDeniedError') {
      toast(t('speech.micDenied'), () => window.api.openMicSettings(), t('speech.openMicSettings'))
    } else {
      toast(t('speech.noMicrophone'))
    }
    return
  }

  let ctx
  let source
  let node
  try {
    ctx = new AudioContext({ sampleRate: SAMPLE_RATE })
    // The permission prompt (the first time) breaks the chain of the user's
    // click — without a resume the context stays suspended and hears
    // nothing at all.
    if (ctx.state === 'suspended') await ctx.resume()
    source = ctx.createMediaStreamSource(stream)
    node = ctx.createScriptProcessor(4096, 1, 1)
  } catch {
    stream.getTracks().forEach((tr) => tr.stop())
    toast(t('speech.noMicrophone'))
    return
  }
  if (ctx.state !== 'running') {
    stream.getTracks().forEach((tr) => tr.stop())
    toast(t('speech.noMicrophone'))
    return
  }
  const session = {
    editor: target,
    id: await window.api.speech.iatStart(),
    anchor,
    stream, ctx, source, node,
    carry: new Uint8Array(0),
    draft: null,
    text: '',
    sent: false,
    limit: null,
    startedAt: Date.now(),
    ticker: null
  }
  mic = session
  node.onaudioprocess = (ev) => onMicrophone(session, ev.inputBuffer.getChannelData(0), ev.inputBuffer.sampleRate)
  source.connect(node)
  // a ScriptProcessor only runs while it is connected to the output; its
  // own output stays silent, so nothing is played back
  node.connect(ctx.destination)
  speech.listening = true
  speech.listener = target
  speech.level = 0
  speech.draft = ''
  speech.seconds = 0
  speech.finalizing = false
  // how long the microphone has been open — shown while it listens
  session.ticker = setInterval(() => {
    speech.seconds = (Date.now() - session.startedAt) / 1000
  }, 200)
  session.limit = setTimeout(() => stopDictation(), DICTATION_LIMIT)
}

/** 16 kHz / 16 bit PCM out of a microphone buffer, in 40 ms frames */
function onMicrophone(session, input, rate) {
  const ratio = rate / SAMPLE_RATE
  const count = Math.floor(input.length / ratio)
  const out = new Uint8Array(count * 2)
  const view = new DataView(out.buffer)
  let sum = 0
  for (let i = 0; i < count; i++) {
    // (a different rate is resampled by picking the nearest sample — good
    // enough for speech)
    const v = ratio === 1 ? input[i] : input[Math.floor(i * ratio)]
    sum += v * v
    view.setInt16(i * 2, Math.max(-1, Math.min(1, v)) * 32767, true)
  }
  speech.level = Math.min(1, Math.sqrt(sum / Math.max(1, count)) * 7)
  // the frames must be exact — the previous buffer's rest goes in front
  const buf = new Uint8Array(session.carry.length + out.length)
  buf.set(session.carry)
  buf.set(out, session.carry.length)
  let i = 0
  for (; i + FRAME_BYTES <= buf.length; i += FRAME_BYTES) {
    window.api.speech.iatFrame(session.id, buf.slice(i, i + FRAME_BYTES).buffer)
    session.sent = true
  }
  session.carry = buf.slice(i)
}

function onDictationEvent(p) {
  const session = mic
  // an event of a session that is already closed
  if (!session || p.id !== session.id) return
  if (p.type === 'result') {
    session.text = p.text || ''
    showDraft(session)
  } else if (p.type === 'end') {
    finishDictation(session, p.text || '')
  } else if (p.type === 'error') {
    finishDictation(session, p.text || '')
    toast(speechErrorMessage(p.error))
  }
}

/** the recognised text so far, as a draft right where it will land */
function showDraft(session) {
  speech.draft = session.text
  // an input has no room for a draft — the text is shown next to it
  if (isField(session.editor)) return
  let span = session.draft
  if (!span || !span.isConnected || !session.editor.contains(span)) {
    span = document.createElement('span')
    span.className = 'speech-draft'
    session.draft = span
    const at = session.anchor.startContainer
    if (at.isConnected && session.editor.contains(at)) session.anchor.insertNode(span)
    else session.editor.appendChild(span)
  }
  span.textContent = session.text
}

/** the microphone is released; the text becomes part of the note */
function finishDictation(session, text) {
  closeMicrophone(session)
  const editor = session.editor
  const span = session.draft
  editor.focus()
  // an input: the text goes into its value, at the caret
  if (isField(editor)) {
    if (text.trim()) {
      const { start, end } = session.anchor
      editor.value = editor.value.slice(0, start) + text + editor.value.slice(end)
      const at = start + text.length
      try { editor.setSelectionRange(at, at) } catch { /* not every input has a caret */ }
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return
  }
  const sel = window.getSelection()
  if (text.trim()) {
    const r = document.createRange()
    if (span && span.isConnected && editor.contains(span)) r.selectNode(span)
    else if (session.anchor.startContainer.isConnected && editor.contains(session.anchor.startContainer)) {
      r.setStart(session.anchor.startContainer, session.anchor.startOffset)
      r.collapse(true)
    } else {
      r.selectNodeContents(editor)
      r.collapse(false)
    }
    sel.removeAllRanges()
    sel.addRange(r)
    // one editing command → one undo step; the editor's own input handler
    // picks the change up for saving
    document.execCommand('insertText', false, text)
    // a window that is not frontmost refuses the command (the note can well be
    // dictated while another app is in front): the text goes in directly
    if (span && span.isConnected && editor.contains(span)) {
      const node = document.createTextNode(text)
      span.replaceWith(node)
      const after = document.createRange()
      after.setStartAfter(node)
      after.collapse(true)
      sel.removeAllRanges()
      sel.addRange(after)
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    }
  } else if (span && span.isConnected) {
    span.remove()
  }
}

/** release the microphone and forget the session */
function closeMicrophone(session) {
  if (mic !== session) return
  mic = null
  clearTimeout(session.limit)
  clearInterval(session.ticker)
  session.stream.getTracks().forEach((tr) => tr.stop())
  session.node.onaudioprocess = null
  try {
    session.source.disconnect()
    session.node.disconnect()
    session.ctx.close()
  } catch { /* already closed */ }
  speech.listening = false
  speech.listener = null
  speech.level = 0
  speech.draft = ''
  speech.seconds = 0
  speech.finalizing = false
}

/** the button again: hand over what is left and wait for the final text */
export async function stopDictation() {
  const session = mic
  if (!session) return
  // the microphone is off at once — its last words are already on their way
  session.stream.getTracks().forEach((tr) => tr.stop())
  speech.finalizing = true
  if (!session.sent) {
    window.api.speech.iatCancel(session.id)
    finishDictation(session, '')
    return
  }
  await window.api.speech.iatEnd(session.id)
}

/** the editor goes away (a closed sticky): drop the dictation */
export function cancelDictation(editor) {
  const session = mic
  if (!session) return
  if (editor && session.editor !== editor) return
  window.api.speech.iatCancel(session.id)
  const span = session.draft
  closeMicrophone(session)
  if (span && span.isConnected) span.remove()
}

/* ------------------------------------------------------------------ */
/* read aloud                                                          */
/* ------------------------------------------------------------------ */

let player = null
let audio = null

/** the loudspeaker button: read the selection, or the whole note */
export function toggleSpeech(editor, { title = '' } = {}) {
  if (speech.speaking && speech.reader === editor) {
    stopSpeech()
    return
  }
  speakEditor(editor, title)
}

export function speakEditor(editor, title) {
  if (!editor || !window.api?.speech) return
  if (!speech.ttsConfigured) {
    toast(t('speech.errNoSynthesisKeys'))
    return
  }
  stopSpeech()
  const sel = window.getSelection()
  const range = sel.rangeCount === 1 && editor.contains(sel.getRangeAt(0).commonAncestorContainer) ? sel.getRangeAt(0) : null
  const selected = !!(range && !range.collapsed)
  const plan = buildPlan(editor, selected ? range : null, selected ? '' : String(title || '').trim())
  if (!plan.chunks.length) {
    toast(t('speech.nothing'))
    return
  }
  play(plan, editor)
}

/** read a piece of text that is not in an editor (the settings' preview) */
export function speakPreview(text) {
  if (!window.api?.speech) return
  if (!speech.ttsConfigured) {
    toast(t('speech.errNoSynthesisKeys'))
    return
  }
  stopSpeech()
  const chunks = splitSentences(String(text || '').trim()).map((piece, i, all) => ({
    text: piece,
    at: all.slice(0, i).reduce((n, c) => n + c.length, 0)
  }))
  if (chunks.length) play(planOf(chunks), null)
}

export function stopSpeech() {
  const job = player
  player = null
  if (!job) return
  window.api?.speech?.ttsStop(job.id)
  clearTimeout(job.endTimer)
  clearInterval(job.ticker)
  for (const src of job.sources) {
    try { src.stop() } catch { /* already finished */ }
  }
  setHighlight(null)
  speech.speaking = false
  speech.loading = false
  speech.reader = null
  speech.progress = 0
  speech.chunk = 0
  speech.chunks = 0
  // nothing to mix while idle
  if (audio && audio.state === 'running') audio.suspend().catch(() => {})
}

function getAudio() {
  if (!audio) {
    try {
      audio = new AudioContext()
    } catch {
      return null
    }
  }
  if (audio.state === 'suspended') audio.resume().catch(() => {})
  return audio
}

/* ---- what is read, and where it is in the note ---- */

/** a text node as it is spoken: layout whitespace collapsed, the zero-width helper gone */
function makeRun(node, range) {
  let from = 0
  let to = node.data.length
  if (range) {
    if (!range.intersectsNode(node)) return null
    if (node === range.startContainer) from = Math.max(from, range.startOffset)
    if (node === range.endContainer) to = Math.min(to, range.endOffset)
  }
  let text = ''
  const map = []
  for (let i = from; i < to; i++) {
    const ch = node.data[i]
    if (ch === '\u200B') continue
    if (/\s/.test(ch)) {
      if (text.endsWith(' ')) continue
      text += ' '
    } else {
      text += ch
    }
    map.push(i)
  }
  return text.trim() ? { node, text, map } : null
}

/**
 * The readable text of an editor (or of a selection inside it): sentences
 * in reading order, each knowing the DOM range it covers — the reading
 * highlight needs it, the service only gets the text.
 */
function buildPlan(editor, range, title) {
  const runs = []
  const lineStarts = new Set()      // the run indexes a new line begins with
  const visit = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const run = makeRun(child, range)
        if (run) runs.push(run)
        continue
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue
      const tag = child.nodeName
      // a formula, a checkbox and the dictation draft are not spoken
      if (tag === 'SCRIPT' || tag === 'STYLE' || child.matches?.('.math-tex, .md-task, .speech-draft')) continue
      if (tag === 'BR' || tag === 'IMG' || tag === 'HR') {
        if (runs.length) lineStarts.add(runs.length)
        continue
      }
      const block = BLOCK.has(tag)
      if (block && runs.length) lineStarts.add(runs.length)
      visit(child)
      if (block && runs.length) lineStarts.add(runs.length)
    }
  }
  visit(editor)

  // the lines: runs between two line breaks
  const lines = []
  let cur = []
  runs.forEach((run, i) => {
    if (lineStarts.has(i) && cur.length) {
      lines.push(cur)
      cur = []
    }
    cur.push(run)
  })
  if (cur.length) lines.push(cur)

  const chunks = []
  let at = 0
  if (title) {
    chunks.push({ text: title, from: null, to: null, at: 0 })
    at = title.length
  }
  for (const line of lines) {
    const text = line.map((r) => r.text).join('')
    const trimmed = text.trim()
    if (!trimmed) continue
    const lead = text.length - text.trimStart().length
    /** an offset in the line's text → a DOM position */
    const locate = (k) => {
      let base = 0
      for (const r of line) {
        if (k < base + r.text.length) return { node: r.node, offset: r.map[k - base] }
        base += r.text.length
      }
      const last = line[line.length - 1]
      return { node: last.node, offset: last.map[last.map.length - 1] }
    }
    let used = 0
    for (const piece of splitSentences(trimmed)) {
      const from = locate(lead + used)
      const last = locate(lead + used + piece.length - 1)
      chunks.push({ text: piece, from, to: { node: last.node, offset: last.offset + 1 }, at })
      used += piece.length
      at += piece.length
    }
  }
  return planOf(chunks)
}

/** sentences → chunks; a long one without a full stop is cut at a comma or at 60 chars */
function splitSentences(text) {
  const out = []
  for (const sentence of text.split(/(?<=[。！？!?；;…])/)) {
    if (!sentence) continue
    if (sentence.length <= 60) {
      out.push(sentence)
      continue
    }
    for (const part of sentence.split(/(?<=[，,、：:])/)) {
      for (let i = 0; i < part.length; i += 60) out.push(part.slice(i, i + 60))
    }
  }
  return out
}

/** UTF-8 length (the renderer has no Buffer) */
function utf8Length(s) {
  let n = 0
  for (const ch of s) {
    const c = ch.codePointAt(0)
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4
  }
  return n
}

/** group the chunks into service calls (each takes at most 8000 bytes of text) */
function planOf(chunks) {
  const requests = []
  let cur = null
  for (const chunk of chunks) {
    const text = cur ? cur.text + ' ' + chunk.text : chunk.text
    if (!cur || utf8Length(text) > REQUEST_BYTES) {
      cur = { text: chunk.text, from: chunk.at, to: chunk.at + chunk.text.length }
      requests.push(cur)
    } else {
      cur.text = text
      cur.to = chunk.at + chunk.text.length
    }
  }
  const length = chunks.length ? chunks[chunks.length - 1].at + chunks[chunks.length - 1].text.length : 0
  return { chunks, requests, length }
}

/* ---- playing ---- */

function play(plan, editor) {
  const ctx = getAudio()
  if (!ctx) {
    toast(t('speech.errNetwork'))
    return
  }
  const job = {
    id: null,
    editor,
    ctx,
    plan,
    request: -1,
    sources: [],
    playhead: 0,          // ctx time up to which audio is scheduled
    origin: 0,            // ctx time the first chunk started
    marks: [],            // per request: where its audio and its text begin and end
    endTimer: null,
    ticker: null
  }
  player = job
  speech.speaking = true
  speech.loading = true
  speech.reader = editor
  speech.progress = 0
  speech.chunk = 0
  speech.chunks = plan.chunks.length
  nextRequest(job)
}

function nextRequest(job) {
  job.request++
  const req = job.plan.requests[job.request]
  if (!req) return
  job.marks.push({ from: job.playhead, to: null, chars: req.from, charsEnd: req.to })
  const settings = state.settings
  window.api.speech.ttsStart({
    text: req.text,
    voice: settings.speechVoice || 'xiaoyan',
    speed: Number(settings.speechSpeed ?? 50)
  }).then((id) => {
    if (player === job) job.id = id
    else window.api.speech.ttsStop(id)
  }).catch(() => {
    if (player === job) stopSpeech()
  })
}

function onTtsEvent(p) {
  const job = player
  if (!job || p.id !== job.id) return
  if (p.type === 'audio') {
    schedule(job, p.pcm)
  } else if (p.type === 'end') {
    const mark = job.marks[job.marks.length - 1]
    if (mark) mark.to = job.playhead
    if (job.request + 1 < job.plan.requests.length) {
      // the next part is requested while this one is still playing
      nextRequest(job)
    } else {
      // everything is scheduled: the reading ends with the last sample
      const left = Math.max(0, job.playhead - job.ctx.currentTime)
      job.endTimer = setTimeout(() => { if (player === job) stopSpeech() }, left * 1000 + 150)
    }
  } else if (p.type === 'error') {
    stopSpeech()
    toast(speechErrorMessage(p.error))
  }
}

/** queue a piece of 16 kHz / 16 bit PCM right behind the one before it */
function schedule(job, pcm) {
  const bytes = pcm instanceof ArrayBuffer ? new Uint8Array(pcm) : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const samples = bytes.byteLength >> 1
  if (!samples) return
  const buffer = job.ctx.createBuffer(1, samples, SAMPLE_RATE)
  const data = buffer.getChannelData(0)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < samples; i++) data[i] = view.getInt16(i * 2, true) / 32768
  const source = job.ctx.createBufferSource()
  source.buffer = buffer
  source.connect(job.ctx.destination)
  const when = Math.max(job.ctx.currentTime + 0.05, job.playhead)
  source.start(when)
  job.playhead = when + buffer.duration
  job.sources.push(source)
  if (speech.loading) {
    speech.loading = false
    job.origin = when
    job.ticker = setInterval(() => follow(job), 150)
  }
}

/** highlight the sentence being read */
function follow(job) {
  // where the audio is, in seconds of the audio clock — the first request
  // starts when the first sound does
  const at = job.ctx.currentTime - job.origin + (job.marks.length ? job.marks[0].from : 0)
  let chars = 0
  // how far into the text the audio is: exact for a request whose audio is
  // complete, estimated from its length for the one still coming in
  for (const mark of job.marks) {
    if (at < mark.from) break
    const span = mark.to ?? (mark.charsEnd - mark.chars) / CHARS_PER_SECOND
    const share = Math.min(1, Math.max(0, (at - mark.from) / Math.max(0.05, span)))
    chars = mark.chars + share * (mark.charsEnd - mark.chars)
    if (at < mark.from + span) break
  }
  speech.progress = job.plan.length ? Math.min(1, chars / job.plan.length) : 0
  const at2 = job.plan.chunks.findIndex((c) => chars >= c.at && chars < c.at + c.text.length)
  const chunk = at2 >= 0 ? job.plan.chunks[at2] : null
  // which sentence is being read (the progress hint shows it)
  speech.chunk = chunk ? at2 + 1 : Math.min(speech.chunks, speech.chunk || 1)
  setHighlight(chunk, job.editor)
}

function setHighlight(chunk, editor) {
  if (!CSS.highlights?.set) return
  if (!chunk?.from || !chunk.from.node.isConnected || !editor?.contains(chunk.from.node)) {
    CSS.highlights.delete(HIGHLIGHT)
    return
  }
  const r = document.createRange()
  r.setStart(chunk.from.node, chunk.from.offset)
  r.setEnd(chunk.to.node, chunk.to.offset)
  CSS.highlights.set(HIGHLIGHT, new Highlight(r))
  chunk.from.node.parentElement?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
}
