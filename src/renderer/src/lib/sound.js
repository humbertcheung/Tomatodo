/**
 * The pomodoro sounds — short, synthesised on the spot (no audio files).
 *
 *   bubble — a very short pop (the "a task is done" sound)
 *   chime  — two notes with a longer tail
 *   drop   — a falling tone
 *
 * The context is created once and reused: a new AudioContext per sound
 * would start in the "suspended" state on some systems and the sound would
 * be lost.
 */

let ctx = null
function context() {
  if (ctx) return ctx
  try {
    ctx = new (window.AudioContext || window.webkitAudioContext)()
  } catch { return null }
  return ctx
}

/** the browser may keep the context suspended until the first interaction */
export function unlockAudio() {
  const c = context()
  if (c && c.state === 'suspended') c.resume().catch(() => {})
}

/** one note with an envelope — the building block of every sound */
function note(c, { freq, to = null, type = 'sine', at = 0, gain = 0.13, attack = 0.008, decay = 0.22 }) {
  const o = c.createOscillator()
  const g = c.createGain()
  o.type = type
  const t0 = c.currentTime + at
  o.frequency.setValueAtTime(freq, t0)
  if (to) o.frequency.exponentialRampToValueAtTime(Math.max(1, to), t0 + attack + decay)
  g.gain.setValueAtTime(0.0001, t0)
  g.gain.exponentialRampToValueAtTime(gain, t0 + attack)
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + attack + decay)
  o.connect(g)
  g.connect(c.destination)
  o.start(t0)
  o.stop(t0 + attack + decay + 0.05)
}

export const SOUNDS = {
  bubble: (c) => {
    // a very short pop: the pitch jumps up while the sound dies away
    note(c, { freq: 520, to: 1150, type: 'sine', gain: 0.16, attack: 0.004, decay: 0.13 })
    note(c, { freq: 1150, to: 900, type: 'triangle', at: 0.02, gain: 0.05, attack: 0.003, decay: 0.09 })
  },
  chime: (c) => {
    note(c, { freq: 783.99, type: 'sine', gain: 0.12, attack: 0.01, decay: 0.42 })
    note(c, { freq: 1174.66, type: 'sine', at: 0.09, gain: 0.09, attack: 0.01, decay: 0.46 })
  },
  drop: (c) => {
    note(c, { freq: 1400, to: 420, type: 'sine', gain: 0.14, attack: 0.004, decay: 0.2 })
    note(c, { freq: 700, to: 320, type: 'sine', at: 0.1, gain: 0.06, attack: 0.004, decay: 0.18 })
  }
}

export const SOUND_IDS = ['bubble', 'chime', 'drop']

/** the state of the audio context (for the probes) */
export function soundContextState() {
  const c = context()
  return c ? { state: c.state, rate: c.sampleRate } : null
}

/** play a sound by id (an unknown id falls back to the pop) */
export function playSound(id) {
  const c = context()
  if (!c) return
  if (c.state === 'suspended') c.resume().catch(() => {})
  try {
    ;(SOUNDS[id] || SOUNDS.bubble)(c)
  } catch { /* audio unavailable */ }
}
