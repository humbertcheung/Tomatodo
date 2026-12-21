<script setup>
import { computed, reactive, ref, onMounted, onBeforeUnmount } from 'vue'
import { t, setLanguage } from '../i18n'
import { Play, Pause, RotateCcw, Pin, PinOff, X } from 'lucide-vue-next'

/**
 * The pomodoro minimal mode.
 *
 * This window carries NOTHING but the tomato card — every other feature of
 * the app belongs to the main window. It therefore keeps its own tiny
 * state (the timer comes from the main process, which broadcasts it to
 * every window) and never touches the main app's store.
 */
const tomatoImg = ref(null)
const pinned = ref(false)
// macOS draws the traffic lights INSIDE the content (hiddenInset) — the
// strip keeps room for them; on Windows the window has a normal title bar
const isMac = window.api?.platform === 'darwin'
const pomo = reactive({ running: false, mode: 'work', remainingMs: 25 * 60 * 1000, totalMs: 25 * 60 * 1000, sessionsToday: 0 })

const clock = computed(() => {
  const s = Math.max(0, Math.round(pomo.remainingMs / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
})

// phase progress (elapsed fraction of the current pomodoro/break)
const phasePct = computed(() => {
  if (!pomo.totalMs) return 0
  const p = 1 - pomo.remainingMs / pomo.totalMs
  return Math.max(0, Math.min(100, Math.round(p * 100)))
})

async function toggleRun() {
  const next = pomo.running ? await window.api.pomodoro.pause() : await window.api.pomodoro.start()
  Object.assign(pomo, next)
}
async function resetPomo() {
  Object.assign(pomo, await window.api.pomodoro.reset())
}
/** switch the phase by hand — 专注 ↔ 休息 */
async function switchMode() {
  Object.assign(pomo, await window.api.pomodoro.switchMode())
}
function exitFocus() {
  window.api.focus.close()
}
async function togglePin() {
  pinned.value = await window.api.focus.togglePin()
}

// the theme and the language come from the settings — the card has to look
// the same as the rest of the app
async function applyLook() {
  try {
    const settings = await window.api.settings.all()
    const pref = settings.theme ?? 'system'
    const dark = pref === 'dark' || (pref === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    const lang = settings.language ?? 'system'
    const sys = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
    setLanguage(lang === 'system' ? sys : lang)
  } catch { /* the defaults are fine */ }
}

// bumped when the language changes — the template depends on it, so the
// card picks the new wording without being reopened
const langTick = ref(0)

function onKeydown(e) {
  if (e.key === 'Escape') exitFocus()
}

let offTick = null
let offTheme = null
let offLang = null
onMounted(async () => {
  tomatoImg.value = await window.api.assetUrl('tomato-cutout.png')
  await applyLook()
  offTick = window.api.onPomodoroTick((p) => { Object.assign(pomo, p) })
  offTheme = window.api.onThemeChanged((mode) => { document.documentElement.dataset.theme = mode })
  offLang = window.api.onLanguageChanged((lang) => {
    setLanguage(lang === 'en' ? 'en' : lang === 'system'
      ? (navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en')
      : lang)
    langTick.value++
  })
  window.addEventListener('keydown', onKeydown)
  Object.assign(pomo, await window.api.pomodoro.get())
})
onBeforeUnmount(() => {
  offTick?.(); offTheme?.(); offLang?.()
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div class="compact" :class="{ break: pomo.mode === 'break', mac: isMac }" :data-lang="langTick">
    <!-- traffic-light strip: draggable, pin lives at its right end -->
    <div class="light-strip">
      <button class="pin-top" :class="{ on: pinned }" :aria-label="pinned ? t('pin.on') : t('pin.off')" @click="togglePin">
        <component :is="pinned ? Pin : PinOff" :size="14" />
      </button>
    </div>

    <div class="card-glow"></div>

    <!-- content row: vertically centered below the traffic-light strip -->
    <div class="content-row">
      <!-- left: tomato with countdown inside -->
      <button class="tomato-btn" :aria-label="pomo.running ? t('pomo.pause') : t('pomo.start')" @click="toggleRun">
        <img class="tomato-img" :src="tomatoImg" alt="" />
        <span class="tomato-clock">{{ clock }}</span>
      </button>

      <!-- right: stats + controls -->
      <div class="right-col">
        <div class="mode-line">
          <!-- the chip switches the phase by hand -->
          <button
            class="mode-chip" :class="{ run: pomo.running }"
            :title="t('pomo.switchModeHint')" :aria-label="t('pomo.switchModeHint')"
            @click="switchMode"
          >
            {{ pomo.mode === 'work' ? t('focus.work') : t('focus.break') }}
          </button>
          <span class="sessions">{{ t('focus.sessions', { n: pomo.sessionsToday }) }}</span>
        </div>

        <!-- phase progress: informative bar replaces the bare dots -->
        <div class="phase-row">
          <div class="phase-track">
            <div class="phase-fill" :style="{ width: phasePct + '%' }"></div>
          </div>
          <span class="phase-pct">{{ phasePct }}%</span>
        </div>

        <div class="ctrl-row">
          <button class="ctrl" :aria-label="pomo.running ? t('pomo.pause') : t('pomo.start')" @click="toggleRun">
            <component :is="pomo.running ? Pause : Play" :size="15" />
          </button>
          <button class="ctrl" :aria-label="t('pomo.reset')" @click="resetPomo">
            <RotateCcw :size="15" />
          </button>
          <button class="ctrl exit" :aria-label="t('focus.exit')" @click="exitFocus">
            <X :size="15" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.compact {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  flex-direction: column;
  border-radius: 0;
  background: var(--focus-grad);
  overflow: hidden;
  user-select: none;
}
.compact.break {
  background: var(--focus-grad-break);
}

/* traffic-light strip: keeps system lights clear, draggable, pin on the right */
.light-strip {
  height: 32px;
  flex-shrink: 0;
  -webkit-app-region: drag;
  display: flex;
  align-items: center;
  padding: 0 6px 0 8px;
}
/* room for the macOS system lights, which sit inside the content */
.compact.mac .light-strip { padding-left: 70px; }
.pin-top {
  margin-left: auto;
  -webkit-app-region: no-drag;
  width: 26px; height: 26px;
  border-radius: var(--r-full);
  border: 1px solid var(--focus-pin-border);
  background: var(--focus-pin-bg);
  color: var(--focus-pin);
  display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer;
  transition: all var(--t-fast);
  box-shadow: 0 1px 4px rgba(0,0,0,0.06);
}
.pin-top:hover { color: #e5484d; transform: translateY(-1px); }
.pin-top.on { color: var(--accent); border-color: var(--accent); }

.card-glow {
  position: absolute;
  width: 220px; height: 220px;
  right: -70px; top: -50px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(229, 72, 77, 0.14), transparent 65%);
  pointer-events: none;
}
.compact.break .card-glow { background: radial-gradient(circle, rgba(63, 174, 90, 0.14), transparent 65%); }

/* content: extra left padding shifts it right; centered in remaining height */
.content-row {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 0 14px 4px 28px; /* left > right → visual balance after the light strip */
  min-height: 0;
}

.tomato-img {
  width: 100%; height: 100%;
  object-fit: contain;
  filter: drop-shadow(0 4px 8px rgba(0,0,0,0.18));
}
.tomato-btn {
  position: relative;
  width: 76px; height: 76px;
  border: none;
  background: transparent;
  padding: 0;
  cursor: pointer;
  flex-shrink: 0;
  animation: bob 2.6s ease-in-out infinite;
  filter: drop-shadow(0 5px 10px rgba(229, 72, 77, 0.28));
}
.compact.break .tomato-btn { filter: drop-shadow(0 5px 10px rgba(63, 174, 90, 0.26)); }
@keyframes bob {
  0%, 100% { transform: translateY(0) scale(1); }
  50% { transform: translateY(-3px) scale(1.03); }
}
.tomato-clock {
  position: absolute;
  left: 50%; top: 57%;
  transform: translate(-50%, -50%);
  font-size: 13px;
  font-weight: 800;
  letter-spacing: 0.5px;
  color: #fff;
  font-variant-numeric: tabular-nums;
  text-shadow: 0 1px 4px rgba(0,0,0,0.25);
}

.right-col {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
  position: relative;
  z-index: 1;
}
.mode-line { display: flex; align-items: center; gap: 7px; min-width: 0; }
.mode-chip {
  font-size: 11px;
  font-weight: 700;
  color: var(--focus-chip);
  background: var(--focus-chip-bg);
  border-radius: var(--r-full);
  padding: 2px 9px;
  flex-shrink: 0;
  /* it is a button now — the switch between 专注 and 休息 */
  border: none;
  font-family: inherit;
  cursor: pointer;
  transition: all var(--t-fast);
}
.mode-chip:hover { filter: brightness(0.94); box-shadow: 0 0 0 3px var(--focus-chip-bg); }
.mode-chip.run { animation: chipGlow 2s ease-in-out infinite; }
@keyframes chipGlow {
  0%, 100% { box-shadow: 0 0 0 0 rgba(229,72,77,0.25); }
  50% { box-shadow: 0 0 0 5px rgba(229,72,77,0); }
}
.compact.break .mode-chip { color: var(--success); background: color-mix(in srgb, var(--success) 14%, transparent); }
.sessions {
  font-size: 11px;
  color: var(--focus-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.compact.break .sessions { color: color-mix(in srgb, var(--success) 65%, var(--focus-muted)); }

/* phase progress bar */
.phase-row { display: flex; align-items: center; gap: 8px; }
.phase-track {
  flex: 1;
  height: 5px;
  border-radius: var(--r-full);
  background: var(--focus-track);
  overflow: hidden;
}
.phase-fill {
  height: 100%;
  border-radius: var(--r-full);
  background: #e5484d;
  transition: width 0.9s linear;
}
.compact.break .phase-fill { background: var(--success); }
.phase-pct {
  font-size: 10px;
  font-weight: 600;
  color: var(--focus-muted);
  font-variant-numeric: tabular-nums;
  width: 30px;
  text-align: right;
  flex-shrink: 0;
}

.ctrl-row { display: flex; gap: 6px; }
.ctrl {
  width: 27px; height: 27px;
  border-radius: var(--r-full);
  border: 1px solid var(--focus-btn-border);
  background: var(--focus-btn-bg);
  color: var(--focus-btn-fg);
  display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer;
  transition: all var(--t-fast);
  box-shadow: 0 1px 4px rgba(0,0,0,0.06);
}
.ctrl:hover { transform: translateY(-1px); color: #e5484d; }
.compact.break .ctrl:hover { color: var(--success); }
.ctrl.exit:hover { color: var(--danger); }
</style>
