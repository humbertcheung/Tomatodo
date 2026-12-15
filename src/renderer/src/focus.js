/**
 * The pomodoro minimal mode — a window of its own, locked to 320×140.
 *
 * It carries NOTHING but the tomato card: every other feature belongs to
 * the main window (the main process routes them there).
 */
import { createApp } from 'vue'
import PomodoroFocus from './components/PomodoroFocus.vue'
import './style/tokens.css'
import './style/focus.css'

createApp(PomodoroFocus).mount('#focus-app')

// the same debug hook the other windows have (harmless in production)
window.__todoDebug = {}
