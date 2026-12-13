/**
 * Speech services — iFlytek's two WebSocket APIs:
 *
 *   dictation  (语音听写)          microphone audio in, text out
 *   read aloud (在线语音合成)      text in, audio out
 *
 * The credentials never leave this process. The renderer only exchanges
 * audio frames and text; it cannot read the keys.
 *
 * The synthesis is streamed: the service returns the audio in chunks while
 * it is still working, and every chunk is forwarded at once — so reading
 * starts after the first one (~0.3 s) and a whole note costs ONE call
 * (the service meters calls, not characters).
 *
 * A dictation session holds at most 60 s of audio, so a longer dictation is
 * rotated into a new session behind the scenes; the recognised text is
 * stitched together here, in order.
 */
import crypto from 'node:crypto'
import { ipcMain, shell } from 'electron'
import { getSetting } from './db'

const TTS = { host: 'tts-api.xfyun.cn', path: '/v2/tts' }
const IAT = { host: 'iat-api.xfyun.cn', path: '/v2/iat' }
const AUDIO = { format: 'audio/L16;rate=16000', encoding: 'raw' }
const FRAME_BYTES = 1280                 // 40 ms of 16 kHz / 16 bit / mono
const FRAME_MS = 40
const SESSION_LIMIT = FRAME_BYTES * 1220 // ~49 s — a dictation session may hold 60
const QUEUE_LIMIT = 250                  // 10 s of audio waiting = the network stalled
const TTS_TEXT_LIMIT = 8000              // bytes, per the service

/** the voices offered in the settings (the free basic ones) */
const VOICES = ['xiaoyan', 'aisjielid', 'aisxuning']

let seq = 0
const dictations = new Map()
const syntheses = new Map()

/* ---------------- credentials ---------------- */

/**
 * The credentials the user entered in the settings — one set for the
 * recognition (语音听写), one for the synthesis (语音合成): they are two
 * different applications on the 讯飞 console, each with its own keys.
 *
 * The keys never leave this process.
 */
const CREDS = {
  iat: { appId: 'speechIatAppId', apiKey: 'speechIatApiKey', apiSecret: 'speechIatApiSecret' },
  tts: { appId: 'speechTtsAppId', apiKey: 'speechTtsApiKey', apiSecret: 'speechTtsApiSecret' }
}

/** the credentials of one service (null: they are not filled in) */
export function speechCredentials(kind = 'tts') {
  const keys = CREDS[kind] || CREDS.tts
  const c = {}
  for (const [field, setting] of Object.entries(keys)) {
    const v = getSetting(setting)
    c[field] = typeof v === 'string' ? v.trim() : ''
  }
  return c.appId && c.apiKey && c.apiSecret ? c : null
}

/** which of the two services are ready to use */
export function speechStatus() {
  return {
    iat: !!speechCredentials('iat'),
    tts: !!speechCredentials('tts'),
    voices: VOICES
  }
}

/** the signed request URL (HMAC-SHA256 over host, date and the request line) */
function authUrl(service, c) {
  const date = new Date().toUTCString()
  const origin = `host: ${service.host}\ndate: ${date}\nGET ${service.path} HTTP/1.1`
  const signature = crypto.createHmac('sha256', c.apiSecret).update(origin).digest('base64')
  const authorization = Buffer.from(
    `api_key="${c.apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`
  ).toString('base64')
  return `wss://${service.host}${service.path}?authorization=${encodeURIComponent(authorization)}&date=${encodeURIComponent(date)}&host=${service.host}`
}

/** a service failure, by code — the renderer turns it into a message */
function failure(code, detail = '') {
  return { code: `XFYUN_${code}`, detail }
}
const NOT_CONFIGURED = { code: 'NOT_CONFIGURED', detail: '' }
const NETWORK = (detail) => ({ code: 'NETWORK', detail })
const TIMEOUT = { code: 'TIMEOUT', detail: '' }

const errorOf = (e) => (e && e.code ? e : NETWORK(String(e?.message || e)))

/* ---------------- websocket ---------------- */

function connect(url) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') {
      reject(NETWORK('WebSocket is not available'))
      return
    }
    let ws
    try {
      ws = new WebSocket(url)
    } catch (e) {
      reject(NETWORK(e?.message))
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { ws.close() } catch { /* not open */ }
      reject(TIMEOUT)
    }, 10000)
    ws.addEventListener('open', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ws)
    }, { once: true })
    // a refused handshake (bad keys, clock skew, IP white list) ends in 1006
    ws.addEventListener('close', (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(failure('HANDSHAKE', String(e?.code ?? '')))
    }, { once: true })
    ws.addEventListener('error', () => { /* the close event carries the result */ })
  })
}

const parse = (data) => {
  try { return JSON.parse(typeof data === 'string' ? data : String(data)) } catch { return null }
}

/** send to a renderer, whatever became of it */
function toRenderer(sender) {
  return (channel, payload) => {
    if (!sender || sender.isDestroyed()) return
    try { sender.send(channel, payload) } catch { /* the window is going away */ }
  }
}

const clamp = (v, lo, hi, dflt) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt
}

/* ---------------- read aloud ---------------- */

/**
 * Synthesise `text` (≤ 8000 bytes of UTF-8) and stream the audio to the
 * renderer: 16 kHz / 16 bit / mono PCM, in `audio` events, then `end`.
 */
function startSynthesis(opts, send) {
  const id = `tts${++seq}`
  const state = { ws: null, stopped: false }
  syntheses.set(id, state)
  const emit = (type, extra) => send({ id, type, ...extra })

  ;(async () => {
    const creds = speechCredentials('tts')
    if (!creds) return emit('error', { error: NOT_CONFIGURED })
    const text = String(opts?.text ?? '').trim()
    if (!text) return emit('end', { bytes: 0 })
    if (Buffer.byteLength(text, 'utf8') >= TTS_TEXT_LIMIT) return emit('error', { error: failure('TEXT', 'too long') })
    let ws
    try {
      ws = await connect(authUrl(TTS, creds))
    } catch (e) {
      return emit('error', { error: errorOf(e) })
    }
    if (state.stopped) {
      try { ws.close(1000) } catch { /* already closed */ }
      return
    }
    state.ws = ws
    let bytes = 0
    let done = false
    let watchdog = null
    const finish = (error) => {
      if (done) return
      done = true
      clearTimeout(watchdog)
      syntheses.delete(id)
      try { ws.close(1000) } catch { /* already closed */ }
      if (error) emit('error', { error })
      else emit('end', { bytes })
    }
    // the service goes silent if it is done and nobody closes the socket
    const arm = () => {
      clearTimeout(watchdog)
      watchdog = setTimeout(() => finish(failure('STALLED')), 20000)
    }
    arm()
    ws.addEventListener('message', (e) => {
      const msg = parse(e.data)
      if (!msg) return
      // a frame without data (code 0) carries nothing — ignore it
      if (msg.code !== 0) return finish(failure(msg.code, msg.message))
      if (msg.data?.audio) {
        const buf = Buffer.from(msg.data.audio, 'base64')
        bytes += buf.byteLength
        if (buf.byteLength) emit('audio', { pcm: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) })
      }
      if (msg.data?.status === 2) finish()
      else arm()
    })
    ws.addEventListener('close', () => finish())
    ws.addEventListener('error', () => finish(NETWORK('socket')))
    ws.send(JSON.stringify({
      common: { app_id: creds.appId },
      business: {
        aue: 'raw',
        auf: 'audio/L16;rate=16000',
        vcn: VOICES.includes(opts?.voice) ? opts.voice : VOICES[0],
        tte: 'utf8',
        speed: clamp(opts?.speed, 0, 100, 50),
        volume: clamp(opts?.volume, 0, 100, 50),
        pitch: clamp(opts?.pitch, 0, 100, 50)
      },
      data: { status: 2, text: Buffer.from(text, 'utf8').toString('base64') }
    }))
  })()
  return id
}

function stopSynthesis(id) {
  const state = syntheses.get(id)
  if (!state) return
  syntheses.delete(id)
  state.stopped = true
  try { state.ws?.close(1000) } catch { /* not open */ }
}

/** synthesise a short phrase and wait for all of it (the settings' connection test) */
function testSynthesis() {
  const t0 = Date.now()
  return new Promise((resolve) => {
    let settled = false
    const done = (r) => { if (!settled) { settled = true; resolve(r) } }
    const id = startSynthesis({ text: '你好，语音已就绪。' }, (p) => {
      if (p.type === 'end') done({ ok: true, ms: Date.now() - t0, bytes: p.bytes })
      else if (p.type === 'error') done({ ok: false, error: p.error })
    })
    setTimeout(() => { stopSynthesis(id); done({ ok: false, error: TIMEOUT }) }, 15000)
  })
}

/**
 * The connection test of the recognition: the service accepts the
 * handshake only with valid keys (a wrong one is refused right away), so
 * opening the socket proves the credentials.
 */
async function testRecognition() {
  const t0 = Date.now()
  const creds = speechCredentials('iat')
  if (!creds) return { ok: false, error: NOT_CONFIGURED }
  let ws
  try {
    ws = await connect(authUrl(IAT, creds))
  } catch (e) {
    return { ok: false, error: errorOf(e) }
  }
  try { ws.close(1000) } catch { /* already closed */ }
  return { ok: true, ms: Date.now() - t0 }
}

/* ---------------- dictation ---------------- */

/** the words of one result message */
const wordsOf = (result) => (result.ws || []).map((w) => w.cw?.[0]?.w || '').join('')

/**
 * The recognised text of one session. The service keeps revising its
 * earlier words ("dynamic correction"): a `rpl` result replaces the
 * messages number rg[0]…rg[1], an `apd` result is appended — so the words
 * are kept per message number and joined in that order.
 */
function createAssembler() {
  const bySn = new Map()
  return {
    push(result) {
      if (result.pgs === 'rpl' && Array.isArray(result.rg)) {
        for (let sn = result.rg[0]; sn <= result.rg[1]; sn++) bySn.delete(sn)
      }
      if (result.sn !== undefined) bySn.set(result.sn, wordsOf(result))
    },
    text: () => [...bySn.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v).join('')
  }
}

/** the text so far — earlier sessions first, then the running ones */
const textOf = (s) => s.committed + s.streams.map((st) => st.assembler.text()).join('')

/** the renderer redraws the draft; ~12 times a second is plenty */
function emitResult(s) {
  const now = Date.now()
  if (now - s.lastEmit >= 80) {
    s.lastEmit = now
    s.send({ id: s.id, type: 'result', text: textOf(s) })
    return
  }
  if (!s.emitTimer) {
    s.emitTimer = setTimeout(() => {
      s.emitTimer = null
      if (!s.done) s.send({ id: s.id, type: 'result', text: textOf(s) })
    }, 80 - (now - s.lastEmit))
  }
}

function cleanup(s) {
  clearInterval(s.pacer)
  clearTimeout(s.emitTimer)
  s.pacer = null
  dictations.delete(s.id)
}

/** the dictation is over — with the final text, or with an error */
function finish(s, error) {
  if (s.done) return
  s.done = true
  const text = textOf(s)
  cleanup(s)
  for (const st of s.streams) {
    try { st.ws?.close(1000) } catch { /* already closed */ }
  }
  s.send(error ? { id: s.id, type: 'error', error, text } : { id: s.id, type: 'end', text })
}

/** the session ended by itself (a long pause) or was ended: hand the text over */
function streamDone(s, st) {
  if (!s.streams.includes(st)) return
  s.committed += st.assembler.text()
  s.streams.splice(s.streams.indexOf(st), 1)
  if (st === s.active) s.active = null
  if (st === s.pending) s.pending = null
  if (!s.active && !s.pending) finish(s)
  else emitResult(s)
}

function sendFrame(s, st, frame) {
  const data = { status: st.frames ? 1 : 0, ...AUDIO, audio: frame.toString('base64') }
  if (!st.frames) {
    st.ws.send(JSON.stringify({
      common: { app_id: s.creds.appId },
      business: { language: 'zh_cn', domain: 'iat', accent: 'mandarin', vad_eos: 10000, dwa: 'wpgs' },
      data
    }))
  } else {
    st.ws.send(JSON.stringify({ data }))
  }
  st.frames++
  st.sent += frame.byteLength
}

/** this session has held enough audio: hand the stream over to a new one */
function rotate(s) {
  const old = s.active
  s.active = null
  if (old && old.ws?.readyState === 1) {
    try { old.ws.send(JSON.stringify({ data: { status: 2, ...AUDIO, audio: '' } })) } catch { /* closing */ }
  }
  openStream(s)
}

function openStream(s) {
  connect(authUrl(IAT, s.creds)).then((ws) => {
    if (s.done) {
      try { ws.close(1000) } catch { /* already closed */ }
      return
    }
    const st = { ws, assembler: createAssembler(), frames: 0, sent: 0 }
    ws.addEventListener('message', (e) => {
      const msg = parse(e.data)
      if (!msg || s.done) return
      if (msg.code !== 0) {
        finish(s, failure(msg.code, msg.message))
        return
      }
      if (msg.data?.result) {
        st.assembler.push(msg.data.result)
        emitResult(s)
      }
      if (msg.data?.status === 2) streamDone(s, st)
    })
    ws.addEventListener('close', () => streamDone(s, st))
    ws.addEventListener('error', () => streamDone(s, st))
    s.streams.push(st)
    // the stream that takes the frames from here on
    if (!s.active) s.active = st
    s.pending = null
  }).catch((e) => finish(s, errorOf(e)))
}

function startDictation(send) {
  const creds = speechCredentials('iat')
  const id = `iat${++seq}`
  const s = {
    id, send, creds,
    streams: [],       // one entry per service session, in order
    active: null,      // the session that currently takes the audio
    pending: null,     // a session still being opened
    queue: [],
    pacer: null,
    emitTimer: null,
    lastEmit: 0,
    committed: '',     // the text of the sessions that were closed
    ending: false,
    ended: false,
    done: false
  }
  dictations.set(id, s)
  if (!creds) {
    finish(s, NOT_CONFIGURED)
    return id
  }
  // the service takes 40 ms of audio every 40 ms — never faster
  s.pacer = setInterval(() => {
    if (s.done || !s.active || s.active.ws.readyState !== 1) return
    const frame = s.queue.shift()
    if (frame) {
      sendFrame(s, s.active, frame)
      if (s.active.sent >= SESSION_LIMIT) rotate(s)
    } else if (s.ending && !s.ended) {
      s.ended = true
      try { s.active.ws.send(JSON.stringify({ data: { status: 2, ...AUDIO, audio: '' } })) } catch { /* closing */ }
    }
  }, FRAME_MS)
  s.pending = true
  openStream(s)
  return id
}

function pushFrame(id, pcm) {
  const s = dictations.get(id)
  if (!s || s.done || s.ending) return
  const bytes = pcm instanceof ArrayBuffer ? new Uint8Array(pcm)
    : ArrayBuffer.isView(pcm) ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength) : null
  if (!bytes || !bytes.byteLength) return
  for (let i = 0; i < bytes.byteLength; i += FRAME_BYTES) {
    // a stalled network must not pile up minutes of audio
    if (s.queue.length >= QUEUE_LIMIT) s.queue.shift()
    // a Buffer, not a Uint8Array: only it knows how to write base64 (the
    // service answers 10161 "parse base64 string error" to anything else)
    s.queue.push(Buffer.from(bytes.buffer, bytes.byteOffset + i, Math.min(FRAME_BYTES, bytes.byteLength - i)))
  }
}

/** the user stopped talking: send what is left, then wait for the final text */
function endDictation(id) {
  const s = dictations.get(id)
  if (!s || s.done || s.ending) return
  s.ending = true
  // nothing was ever said
  if (!s.streams.some((st) => st.frames) && !s.queue.length) return finish(s)
  setTimeout(() => finish(s), 6000)
}

function cancelDictation(id) {
  const s = dictations.get(id)
  if (!s) return
  s.done = true
  cleanup(s)
  for (const st of s.streams) {
    try { st.ws?.close(1000) } catch { /* already closed */ }
  }
}

/* ---------------- IPC ---------------- */

export function registerSpeechIpc() {
  ipcMain.handle('speech:status', () => speechStatus())
  ipcMain.handle('speech:tts:start', (e, opts) => {
    const send = toRenderer(e.sender)
    const id = startSynthesis(opts && typeof opts === 'object' ? opts : {}, (p) => send('speech:tts:event', p))
    e.sender.once('destroyed', () => stopSynthesis(id))
    return id
  })
  ipcMain.handle('speech:tts:stop', (_e, id) => { stopSynthesis(String(id)); return true })
  ipcMain.handle('speech:iat:start', (e) => {
    const send = toRenderer(e.sender)
    const id = startDictation((p) => send('speech:iat:event', p))
    e.sender.once('destroyed', () => cancelDictation(id))
    return id
  })
  ipcMain.handle('speech:iat:frame', (_e, id, pcm) => { pushFrame(String(id), pcm); return true })
  ipcMain.handle('speech:iat:end', (_e, id) => { endDictation(id); return true })
  ipcMain.handle('speech:iat:cancel', (_e, id) => { cancelDictation(id); return true })
  ipcMain.handle('speech:test', () => testSynthesis())
  ipcMain.handle('speech:test:iat', () => testRecognition())
  // the microphone is a system permission on macOS — it is granted there
  ipcMain.handle('app:openMicSettings', () => {
    if (process.platform === 'darwin') shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone')
    return process.platform === 'darwin'
  })
}
