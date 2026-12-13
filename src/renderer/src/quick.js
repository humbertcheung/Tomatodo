import { createApp } from 'vue'
import QuickApp from './QuickApp.vue'
import './style/tokens.css'
import './style/quick.css'
import { initSpeech, speech } from './lib/speech'

createApp(QuickApp).mount('#quick-app')

// the dictation of the quick panel needs to know whether the keys are set
initSpeech()

// the same debug hook the main window has (harmless in production)
window.__todoDebug = { speech }
