import { createApp } from 'vue'
import App from './App.vue'
import './style/tokens.css'
import './style/app.css'
// markdown blocks in the note editors (headings, code, quotes, task lists…)
import './style/note-markdown.css'
// the math formulas are rendered with KaTeX
import 'katex/dist/katex.min.css'
import { initStore, state, switchMode, openView } from './store'
import { initSpeech, speech } from './lib/speech'
import { playSound, unlockAudio } from './lib/sound'

const app = createApp(App)
app.config.errorHandler = (err, _inst, info) => {
  ;(window.__errs = window.__errs || []).push(`${info}: ${err?.stack || err}`)
  console.error('[vue]', err)
}
app.mount('#app')

initStore().then(() => {
  document.documentElement.dataset.theme = state.theme
  // dictation / read-aloud (讯飞) — learns whether keys are configured
  initSpeech()
})

// Track window focus: Chromium keeps running CSS animations in a window that
// is visible but NOT focused, which burns a lot of CPU for an animation nobody
// is watching. The `win-focused` class lets the stylesheets pause them.
function syncFocusClass() {
  document.documentElement.classList.toggle('win-focused', document.hasFocus())
}
window.addEventListener('focus', syncFocusClass)
window.addEventListener('blur', syncFocusClass)
syncFocusClass()

// debug/testing hook (harmless in production)
window.__todoDebug = {
  state,
  switchMode,
  openView,
  // dictation / read-aloud state (for the probes)
  speech,
  // the pomodoro sounds (for the probes)
  playSound,
  unlockAudio,
  async soundState() {
    const m = await import('./lib/sound')
    return m.soundContextState()
  },
  async startFocus() {
    const m = await import('./store')
    await m.pomoStart()
  },
  setFocus(v) { state.focusMode = v },
  // the REAL exit path — restores the window bounds (setFocus only flips the
  // flag, leaving the window at 320×140, which hides the sidebar)
  async exitFocus() {
    const m = await import('./store')
    m.exitFocus()
  },
  async toggleFirst() {
    const m = await import('./store')
    const t = m.state.tasks.find((x) => x.status === 'notCompleted')
    if (t) await m.toggleTaskComplete(t)
    return m.state.tasks.filter((x) => x.status === 'completed').length
  },
  counts() {
    return {
      view: state.view,
      total: state.tasks.length,
      completed: state.tasks.filter((x) => x.status === 'completed').length
    }
  }
}
