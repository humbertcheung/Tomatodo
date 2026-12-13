<script setup>
import { ref, onMounted, onBeforeUnmount, computed, nextTick } from 'vue'
import { t } from './i18n'
import { parseSmartDate } from '@shared/nlp'
import { htmlToText } from '@shared/rtf'
import {
  Plus, Check, ArrowRight, Sun, CalendarDays, CalendarClock, ListChecks, StickyNote, Search, Pin,
  ChevronRight, Star, ExternalLink, Clock, Flame, Play, Pause, Mic
} from 'lucide-vue-next'
import { speech, toggleDictation, stopDictation } from './lib/speech'

const tomatoLogo = ref(null)
const inputEl = ref(null)
const subject = ref('')
/* the panel shows two modules: 已计划 (planned) and 便签 (notes) */
const sectionOrder = ref(['planned', 'notes'])
const showPlanned = ref(true)
const showNotes = ref(true)
const data = ref(null)
const kind = ref('todo')            // capture target: 'todo' | 'note'
const parsed = ref(null)

/* rows the user expanded — id → true */
const expanded = ref(new Set())

const SECTION_NAMES = { planned: '已计划', notes: '便签' }

async function loadOrder() {
  // the order AND the visibility flags live in the settings — read both
  try {
    const [flags, saved] = await Promise.all([
      window.api.settings.get('quickModules'),
      window.api.settings.get('quickSectionOrder')
    ])
    showPlanned.value = flags?.planned !== false
    showNotes.value = flags?.notes !== false
    if (Array.isArray(saved) && saved.length) {
      // keep only the sections we actually render, in the saved order
      const known = ['planned', 'notes']
      const order = saved.filter((k) => known.includes(k))
      for (const k of known) if (!order.includes(k)) order.push(k)
      sectionOrder.value = order
    }
  } catch {
    sectionOrder.value = ['planned', 'notes']
  }
}

onMounted(async () => {
  try { tomatoLogo.value = await window.api.iconUrl() } catch { tomatoLogo.value = null }
  try { tomatoCutout.value = await window.api.assetUrl('tomato-cutout.png') } catch { tomatoCutout.value = null }
  window.__quickLogo = tomatoLogo.value
  await loadOrder()
  data.value = await window.api.quickData()
  await loadPomo()
  // the timer ticks in the main process → mirror it into the panel
  window.api.onPomodoroTick((p) => { pomo.value = { ...pomo.value, ...p } })
  document.documentElement.dataset.theme =
    window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  window.api.onThemeChanged((mode) => { document.documentElement.dataset.theme = mode })
  // re-read order + data on every panel invocation (settings may have changed)
  window.api.onQuickShow(async () => {
    await loadOrder()
    data.value = await window.api.quickData()
    await loadPomo()
    focusInput()
  })
  // the order changed in the settings → apply it right away
  window.api.onQuickSectionOrder?.(() => { loadOrder() })
  focusInput()
})

function focusInput() {
  nextTick(() => inputEl.value?.focus())
}

function onInput() {
  try { parsed.value = kind.value === 'todo' ? parseSmartDate(subject.value) : null } catch { parsed.value = null }
}

/* ---------- dictation ---------- */
const listening = computed(() => speech.listening && speech.listener === inputEl.value)
function onMic() {
  if (speech.listening && !listening.value) stopDictation()
  else toggleDictation(inputEl.value)
}

/* ---------- due date + time for the captured task ---------- */
/* the panel follows the app's convention: the DAY lives in due_date and the
   time of day lives in reminder_date (the same split the planned view's add
   bar and the natural-language parser use) */
const dueOpen = ref(false)
const dueDate = ref('')      // yyyy-mm-dd
const dueTime = ref('')      // HH:MM
const dueSet = computed(() => !!dueDate.value)
/* once the user touched the time field it is theirs — a later day change
   must not put a time back */
const timeTouched = ref(false)

function localYMD(offset = 0) {
  const d = new Date()
  d.setDate(d.getDate() + offset)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
/** pick a day and give it a sensible deadline time (unless one was set) */
function applyDueDay(day) {
  dueDate.value = day
  if (!timeTouched.value && !dueTime.value) dueTime.value = '09:00'
}
function pickDue(offset) { applyDueDay(localYMD(offset)) }
function clearDue() {
  dueDate.value = ''
  dueTime.value = ''
  timeTouched.value = false
  dueOpen.value = false
}
function onDueOutside(e) {
  if (!dueOpen.value) return
  if (e.target.closest('.qdue-anchor')) return
  dueOpen.value = false
}
onMounted(() => document.addEventListener('click', onDueOutside))
onBeforeUnmount(() => document.removeEventListener('click', onDueOutside))

/** the chosen deadline as "12月5日 15:30" (or without the time) */
const dueLabel = computed(() => {
  if (!dueDate.value) return ''
  const lang = navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
  const [y, m, d] = dueDate.value.split('-').map(Number)
  const date = new Date(y, m - 1, d).toLocaleDateString(lang, { month: 'short', day: 'numeric' })
  return dueTime.value ? `${date} ${dueTime.value}` : date
})

/** the local HH:MM of an ISO timestamp (the parser hands out UTC strings) */
function isoToHHMM(iso) {
  const d = new Date(iso)
  if (!iso || Number.isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

/** the deadline of the task that is about to be created */
function resolveDue() {
  const picked = dueDate.value
  if (picked) {
    // an explicit pick wins completely — including "no time at all"
    return { day: picked, time: dueTime.value }
  }
  // otherwise the natural-language parser decides; with no date in the title
  // the task is due today (i.e. before the next midnight)
  const time = parsed.value?.reminder ? isoToHHMM(parsed.value.reminder) : ''
  return { day: parsed.value?.dueDate || localYMD(), time }
}

/** the deadline as shown to the user: "今天截止" / "今天 15:30" / "12月5日" */
function dueSummary(day, time) {
  if (!day) return ''
  const today = localYMD()
  if (day === today) return time ? `${t('task.today')} ${time}` : t('quick.dueToday')
  if (day === localYMD(1)) return time ? `${t('task.tomorrow')} ${time}` : t('quick.dueTomorrow')
  const lang = navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
  const [y, m, d] = day.split('-').map(Number)
  const date = new Date(y, m - 1, d).toLocaleDateString(lang, { month: 'short', day: 'numeric' })
  return time ? `${date} ${time}` : date
}

const hint = computed(() => {
  if (kind.value !== 'todo') return ''
  // an explicitly picked deadline always wins over the parsed one
  if (dueDate.value) return '📅 ' + dueLabel.value
  if (!parsed.value?.dueDate) return ''
  const lang = navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
  const d = new Date(parsed.value.dueDate + 'T00:00:00')
  return '📅 ' + d.toLocaleDateString(lang, { month: 'short', day: 'numeric' }) +
    (parsed.value.reminder ? ' ⏰' : '')
})

/* ---------- the small "created" toast ---------- */
const toasts = ref([])
function pushToast(text) {
  const id = Math.random().toString(36).slice(2)
  toasts.value.push({ id, text })
  setTimeout(() => {
    const one = toasts.value.find((x) => x.id === id)
    if (one) one.leaving = true
    setTimeout(() => { toasts.value = toasts.value.filter((x) => x.id !== id) }, 220)
  }, 2200)
}

const noteFilter = ref('')
function secStyle(key) {
  return { order: sectionOrder.value.indexOf(key) }
}

const filteredNotes = computed(() => {
  if (!data.value) return []
  const q = noteFilter.value.trim().toLowerCase()
  if (!q) return data.value.notes
  return data.value.notes.filter((n) =>
    (n.title || '').toLowerCase().includes(q) || (n.preview || '').toLowerCase().includes(q))
})

/* ---------- planned rows ---------- */

function isOpen(id) { return expanded.value.has(id) }
function toggleOpen(id) {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id); else next.add(id)
  expanded.value = next
}

const lang = computed(() => (navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'))

function fmtDue(task) {
  if (!task.due_date && !task.reminder_date) return t('quick.noDate')
  const iso = task.due_date || task.reminder_date
  const d = new Date(iso + 'T00:00:00')
  if (Number.isNaN(d.getTime())) return iso
  const today = new Date()
  const ymd = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`
  const diff = Math.round((new Date(ymd(d)) - new Date(ymd(today))) / 86400000)
  if (diff === 0) return t('quick.dueToday')
  if (diff === 1) return t('quick.dueTomorrow')
  if (diff < 0) return t('quick.dueOverdue')
  return d.toLocaleDateString(lang.value, { month: 'short', day: 'numeric' })
}
function dueKind(task) {
  if (!task.due_date && !task.reminder_date) return 'none'
  const iso = task.due_date || task.reminder_date
  const today = new Date()
  const ymd = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`
  const diff = Math.round((new Date(ymd(new Date(iso + 'T00:00:00'))) - new Date(ymd(today))) / 86400000)
  if (diff < 0) return 'overdue'
  if (diff === 0) return 'today'
  if (diff === 1) return 'tomorrow'
  return 'future'
}

function noteText(n) {
  if (n?.preview) return n.preview
  return htmlToText(n?.content || '')
}

/** the note body as HTML — line breaks and lists render properly */
function asHtml(html) {
  const raw = String(html || '')
  if (!raw) return ''
  if (/<[a-z][\s\S]*>/i.test(raw)) return raw
  return raw
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>')
}
const taskNoteHtml = (task) => asHtml(task?.note_html || '')
const noteHtml = (n) => asHtml(n?.content || '')

async function add(e) {
  if (e && (e.isComposing || e.keyCode === 229)) return // IME composition Enter
  const v = subject.value.trim()
  if (!v) return
  const payload = { kind: kind.value, subject: v }
  let due = null
  if (kind.value === 'todo') {
    // a task without a deadline is due today — it must not silently vanish
    // from the planned list
    due = resolveDue()
    payload.due_date = due.day
    payload.due_has_time = due.time ? 1 : 0
    if (due.time) {
      const [y, m, d] = due.day.split('-').map(Number)
      const [hh, mm] = due.time.split(':').map(Number)
      payload.reminder_date = new Date(y, m - 1, d, hh || 0, mm || 0, 0).toISOString()
    }
  }
  await window.api.quickAdd(payload)
  // a light confirmation — the to-do also carries its deadline, and a task
  // that is due today joins "我的一天" as well
  if (kind.value === 'todo') {
    let text = `${t('quick.todoAdded')} · ${dueSummary(due.day, due.time)}`
    if (due.day === localYMD()) text += ` · ${t('quick.inMyDay')}`
    pushToast(text)
  } else pushToast(t('quick.noteAdded'))
  subject.value = ''
  parsed.value = null
  dueDate.value = ''
  dueTime.value = ''
  timeTouched.value = false
  dueOpen.value = false
  data.value = await window.api.quickData()
  focusInput()
}

async function toggleDone(task) {
  await window.api.quickToggleDone(task.id, true)
  data.value = await window.api.quickData()
}

function openNote(n) {
  window.api.quickOpenNote(n.id)
}

function closePanel() { window.api.quickClose() }
function openMainWin() { window.api.quickOpenMain() }

/* ---------- pomodoro shortcut (mirrors the minimal focus mode card) ---------- */

const tomatoCutout = ref(null)
const pomo = ref({
  running: false,
  mode: 'work',
  remainingMs: 25 * 60 * 1000,
  totalMs: 25 * 60 * 1000,
  sessionsToday: 0
})

const pomoClock = computed(() => {
  const s = Math.max(0, Math.round(pomo.value.remainingMs / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
})
/* the timer counts as "in use" once it was started (running or paused) */
const pomoLive = computed(() => pomo.value.running || pomo.value.remainingMs < pomo.value.totalMs)

async function loadPomo() {
  try { pomo.value = await window.api.pomodoro.get() } catch { /* keep the default */ }
}

async function togglePomo() {
  if (pomo.value.running) {
    pomo.value = await window.api.pomodoro.pause()
    return
  }
  pomo.value = await window.api.pomodoro.start()
  // starting from the panel hands over to the app's minimal tomato card
  try { await window.api.quickOpenFocus?.() } catch { /* the card is optional */ }
}

// 置顶: keep the panel above other windows
const pinned = ref(false)
async function togglePin() {
  pinned.value = await window.api.quickAlwaysOnTop(!pinned.value)
}
onMounted(async () => {
  try { pinned.value = await window.api.quickIsAlwaysOnTop() } catch { pinned.value = false }
})
</script>

<template>
  <div class="qpanel" v-if="data">
    <div class="qhead">
      <img v-if="tomatoLogo" class="qlogo-img" :src="tomatoLogo" alt="Tomatodo" />
      <div v-else class="qlogo"><ListChecks :size="15" /></div>
      <span class="qtitle">{{ t('quick.title') }}</span>
      <!-- pomodoro shortcut: a small card left of the counts -->
      <div class="qpomo" :class="{ live: pomoLive, brk: pomo.mode === 'break' }">
        <button
          class="qpomo-tomato"
          :aria-label="pomo.running ? t('pomo.pause') : t('pomo.start')"
          :title="pomo.running ? t('pomo.pause') : t('pomo.start')"
          @click="togglePomo"
        >
          <img v-if="tomatoCutout" :src="tomatoCutout" alt="" />
          <span v-else class="qpomo-dot"></span>
        </button>
        <span class="qpomo-clock">{{ pomoClock }}</span>
        <button
          class="qpomo-btn"
          :aria-label="pomo.running ? t('pomo.pause') : t('pomo.start')"
          :title="pomo.running ? t('pomo.pause') : t('pomo.start')"
          @click="togglePomo"
        >
          <component :is="pomo.running ? Pause : Play" :size="11" />
        </button>
      </div>
      <span class="qcounts">
        <span class="qcount sun"><Sun :size="12" /> {{ data.overview.myday }}</span>
        <span class="qcount"><CalendarDays :size="12" /> {{ data.overview.due }}</span>
      </span>
      <button
        class="qpin"
        :class="{ on: pinned }"
        :aria-label="pinned ? t('quick.unpin') : t('quick.pin')"
        :aria-pressed="pinned"
        :title="pinned ? t('quick.unpin') : t('quick.pin')"
        @click="togglePin"
      >
        <Pin :size="13" />
      </button>
    </div>

    <!-- capture: inline target toggle + input -->
    <div class="qadd">
      <div class="qkind" role="tablist" :aria-label="t('mode.switch')">
        <button class="qk-btn" :class="{ on: kind === 'todo' }" :aria-selected="kind === 'todo'" role="tab" @click="kind = 'todo'; parsed = null; focusInput()" :aria-label="t('quick.tabTodo')">
          <ListChecks :size="13" />
        </button>
        <button class="qk-btn" :class="{ on: kind === 'note' }" :aria-selected="kind === 'note'" role="tab" @click="kind = 'note'; parsed = null; focusInput()" :aria-label="t('quick.tabNote')">
          <StickyNote :size="13" />
        </button>
      </div>
      <input
        ref="inputEl"
        v-model="subject"
        class="qinput"
        :placeholder="kind === 'todo' ? t('quick.placeholderTodo') : t('quick.placeholderNote')"
        @input="onInput"
        @keydown.enter="add"
        @compositionend="onInput"
        @keydown.esc="closePanel"
      />
      <!-- deadline picker (to-dos only) -->
      <div v-if="kind === 'todo'" class="qdue-anchor">
        <button
          class="qdue-btn"
          :class="{ on: dueSet }"
          :aria-label="t('quick.due')"
          :title="dueSet ? dueLabel : t('quick.due')"
          :aria-expanded="dueOpen"
          @click="dueOpen = !dueOpen"
        >
          <CalendarClock :size="15" />
        </button>
        <div v-if="dueOpen" class="popover qdue-pop" @click.stop>
          <div class="pop-label">{{ t('quick.due') }}</div>
          <div class="qd-presets">
            <button class="qd-chip" @click="pickDue(0)">{{ t('task.today') }}</button>
            <button class="qd-chip" @click="pickDue(1)">{{ t('task.tomorrow') }}</button>
            <button class="qd-chip" @click="pickDue(7)">{{ t('task.nextWeek') }}</button>
          </div>
          <div class="qd-row">
            <label class="qd-field">
              <CalendarDays :size="12" />
              <input v-model="dueDate" type="date" class="qd-input" :aria-label="t('task.due')" @change="applyDueDay(dueDate)" />
            </label>
            <label class="qd-field">
              <Clock :size="12" />
              <input v-model="dueTime" type="time" class="qd-input" :aria-label="t('task.reminder')" @input="timeTouched = true" />
            </label>
          </div>
          <button v-if="dueSet" class="qd-clear" @click="clearDue">{{ t('quick.dueClear') }}</button>
          <div v-else class="qd-hint">{{ t('quick.dueHint') }}</div>
        </div>
      </div>
      <!-- dictation: the words land in the input -->
      <button
        class="qmic-btn"
        :class="{ on: listening }"
        :style="{ '--lv': speech.level.toFixed(2) }"
        :disabled="!speech.iatConfigured"
        :aria-label="listening ? t('speech.stopDictation') : t('speech.dictate')"
        :title="speech.iatConfigured ? (listening ? t('speech.stopDictation') : t('speech.dictate')) : t('speech.errNoRecognitionKeys')"
        @click="onMic"
      ><Mic :size="15" /></button>
      <button class="qadd-btn" :class="{ on: subject.trim() }" :aria-label="t('quick.add')" @click="add">
        <Plus :size="16" />
      </button>
    </div>
    <div class="qhint-row">
      <span v-if="listening" class="qhint speech-draft">{{ speech.draft || t('speech.listening') }}</span>
      <span v-else-if="hint" class="qhint">{{ hint }}</span>
      <span v-else class="qhint dim">{{ kind === 'todo' ? t('add.hint') : t('quick.placeholderNote') }}</span>
    </div>

    <!-- unified scroll body -->
    <div class="qbody">
      <!-- 1) 已计划 -->
      <div v-if="showPlanned" class="qsec-block" :style="secStyle('planned')">
        <div class="qsect">
          <span class="qsect-label">{{ t('quick.planned') }} · {{ data.planned.length }}</span>
        </div>
        <div v-if="!data.planned.length" class="qempty">{{ t('quick.noPlanned') }}</div>
        <div v-for="task in data.planned" :key="task.id" class="qrow">
          <div class="qtask" :class="{ open: isOpen(task.id) }">
            <button class="qcheck" :aria-label="t('quick.markDone')" @click.stop="toggleDone(task)">
              <Check :size="11" />
            </button>
            <button class="qtask-main" @click="toggleOpen(task.id)">
              <span class="qtask-title" :title="task.subject">{{ task.subject }}</span>
              <span class="qtask-tags">
                <span class="qtag" :data-kind="dueKind(task)">
                  <CalendarDays :size="10" /> {{ fmtDue(task) }}
                </span>
                <span v-if="task.importance === 'important'" class="qtag star">
                  <Star :size="10" /> {{ t('quick.important') }}
                </span>
                <span v-if="task.reminder_date" class="qtag bell">
                  <Clock :size="10" /> {{ t('quick.remind') }}
                </span>
              </span>
              <span v-if="isOpen(task.id)" class="qtask-more">
                <span v-if="task.note_html" class="qtask-note qrich" v-html="taskNoteHtml(task)"></span>
                <span v-else class="qtask-note dim">{{ t('quick.noMore') }}</span>
              </span>
            </button>
            <ChevronRight class="qcaret" :class="{ open: isOpen(task.id) }" :size="13" @click.stop="toggleOpen(task.id)" />
          </div>
        </div>
      </div>

      <!-- 2) 便签 -->
      <div v-if="showNotes" class="qsec-block" :style="secStyle('notes')">
        <div class="qsect">
          <span class="qsect-label">{{ t('quick.notes') }} · {{ filteredNotes.length }}</span>
          <div class="qnf">
            <Search :size="11" class="qnf-ico" />
            <input v-model="noteFilter" class="qnf-input" :placeholder="t('quick.notesFilter')" />
          </div>
        </div>
        <div v-if="!filteredNotes.length" class="qempty">{{ t('quick.noNotes') }}</div>
        <div v-for="n in filteredNotes" :key="n.id" class="qrow">
          <div class="qnote" :data-color="n.color" :class="{ open: isOpen(n.id) }" @click="toggleOpen(n.id)">
            <span class="qn-ico"><StickyNote :size="12" /></span>
            <span class="qn-body">
              <span class="qn-title" :title="n.title || noteText(n)">{{ n.title || noteText(n).split('\n')[0] || '…' }}</span>
              <span class="qn-tags">
                <span v-if="n.pinned" class="qtag star"><Pin :size="10" /> {{ t('quick.pinned') }}</span>
                <span class="qtag date">{{ (n.updated_at || '').slice(0, 10) }}</span>
              </span>
              <span v-if="isOpen(n.id)" class="qtask-more">
                <span class="qtask-note qrich" v-html="noteHtml(n)"></span>
                <button class="qopen-btn" @click.stop="openNote(n)">
                  {{ t('quick.openNote') }} <ExternalLink :size="11" />
                </button>
              </span>
            </span>
            <ChevronRight class="qcaret" :class="{ open: isOpen(n.id) }" :size="13" @click.stop="toggleOpen(n.id)" />
          </div>
        </div>
      </div>
    </div>

    <button class="qfoot" @click="openMainWin">
      {{ t('quick.openApp') }} <ArrowRight :size="14" />
    </button>

    <!-- the "created" confirmation -->
    <div class="qtoast-wrap">
      <div v-for="one in toasts" :key="one.id" class="qtoast" :class="{ leaving: one.leaving }">
        <Check :size="12" /> {{ one.text }}
      </div>
    </div>
  </div>
</template>

<style scoped>
.qpanel {
  height: calc(100vh - 12px);
  display: flex;
  flex-direction: column;
  background: var(--bg-popover);
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  overflow: hidden;
  box-shadow: var(--shadow-pop);
  margin: 6px;
  position: relative;
}
.qhead {
  display: flex; align-items: center; gap: 8px; padding: 12px 14px 6px;
  /* the header is the drag handle for the frameless panel */
  -webkit-app-region: drag;
  cursor: default;
  /* the panel is user-resizable — nothing in the bar may force it wider */
  flex-wrap: nowrap;
  min-width: 0;
}
.qlogo-img {
  width: 24px; height: 24px;
  border-radius: 8px;
  object-fit: cover;
  box-shadow: var(--shadow-card);
  -webkit-app-region: no-drag;
}
.qlogo {
  width: 22px; height: 22px;
  border-radius: 7px;
  background: var(--today-grad);
  color: #fff;
  display: flex; align-items: center; justify-content: center;
}
.qtitle {
  font-weight: 600;
  font-size: var(--fs-base);
  /* shrinkable at narrow panel widths — truncate instead of overflowing */
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.qcounts { display: flex; gap: 8px; flex-shrink: 0; }
.qcount {
  display: inline-flex; align-items: center; gap: 4px;
  font-size: var(--fs-xs); color: var(--fg-tertiary);
  font-variant-numeric: tabular-nums;
}
.qcount.sun { color: var(--theme-orange); }

/* 置顶 toggle */
.qpin {
  width: 24px; height: 24px;
  margin-left: 8px;
  padding: 0;
  border: none; border-radius: var(--r-sm);
  background: transparent;
  color: var(--fg-tertiary);
  cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0;
  -webkit-app-region: no-drag;
  transition: background var(--t-fast), color var(--t-fast);
}
.qpin:hover { background: var(--bg-hover); color: var(--fg-secondary); }
.qpin.on { background: var(--accent); color: var(--fg-on-accent); }
.qpin.on:hover { filter: brightness(1.06); }

.qadd {
  display: flex; align-items: center; gap: 8px;
  margin: 6px 12px 0;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  padding: 3px 4px 3px 4px;
  transition: border var(--t-fast), box-shadow var(--t-fast);
  -webkit-app-region: no-drag;
}
.qadd:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.qkind {
  display: flex; gap: 2px;
  background: var(--bg-hover);
  border-radius: var(--r-sm);
  padding: 2px;
  flex-shrink: 0;
}
.qk-btn {
  width: 26px; height: 26px;
  border: none; border-radius: calc(var(--r-sm) - 2px);
  background: transparent;
  color: var(--fg-tertiary);
  cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  transition: background var(--t-fast), color var(--t-fast);
}
.qk-btn.on { background: var(--bg-card); color: var(--accent); box-shadow: var(--shadow-card); }
.qinput {
  flex: 1; border: none; outline: none;
  background: transparent;
  font-size: var(--fs-base);
  color: var(--fg-text);
  padding: 8px 0;
  min-width: 0;
  font-family: inherit;
}
.qinput::placeholder { color: var(--fg-tertiary); }
.qadd-btn {
  width: 28px; height: 28px;
  border: none; border-radius: var(--r-sm);
  background: var(--bg-hover);
  color: var(--fg-tertiary);
  cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  transition: background var(--t-fast), color var(--t-fast), transform var(--t-fast);
  flex-shrink: 0;
}
.qadd-btn.on { background: var(--accent); color: var(--fg-on-accent); }
.qadd-btn:active { transform: scale(0.94); }

/* the microphone: it turns red while it listens and breathes with the voice */
.qmic-btn {
  width: 28px; height: 28px;
  border: none; border-radius: var(--r-sm);
  background: transparent;
  color: var(--fg-tertiary);
  cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  transition: background var(--t-fast), color var(--t-fast), transform var(--t-fast);
  flex-shrink: 0;
  position: relative;
}
.qmic-btn:hover:not(:disabled) { background: var(--bg-hover); color: var(--fg-text); }
.qmic-btn:disabled { opacity: 0.35; cursor: default; }
.qmic-btn.on { color: #fff; background: var(--danger); }
.qmic-btn.on svg { transform: scale(calc(1 + var(--lv, 0) * 0.12)); }
.qmic-btn:active { transform: scale(0.94); }

/* deadline picker (to-dos only) — a clock button next to the add button
   opens a small popover with a date and a time field */
.qdue-anchor { position: relative; display: flex; flex-shrink: 0; }
.qdue-btn {
  width: 28px; height: 28px;
  padding: 0;
  border: none; border-radius: var(--r-sm);
  background: transparent;
  color: var(--fg-tertiary);
  cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  transition: background var(--t-fast), color var(--t-fast);
}
.qdue-btn:hover { background: var(--bg-hover); color: var(--fg-secondary); }
.qdue-btn.on { background: var(--accent-soft); color: var(--accent); }
.qdue-pop {
  /* the quick panel does NOT load app.css, so the popover shell is
     defined here instead of relying on the global .popover rule */
  position: absolute;
  right: 0;
  top: calc(100% + 8px);
  z-index: 100;
  min-width: 240px;
  padding: 8px;
  background: var(--bg-popover);
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  box-shadow: var(--shadow-pop);
  animation: qdue-in var(--t-fast) var(--ease);
}
@keyframes qdue-in {
  from { opacity: 0; transform: translateY(-4px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.qdue-pop .pop-label {
  padding: 4px 4px 6px;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--fg-tertiary);
  text-transform: uppercase;
  letter-spacing: 0.4px;
}
.qd-presets { display: flex; gap: 4px; padding: 2px 2px 8px; }
.qd-chip {
  flex: 1;
  padding: 5px 6px;
  border: none; border-radius: var(--r-sm);
  background: var(--bg-hover);
  color: var(--fg-secondary);
  font-size: var(--fs-xs);
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.qd-chip:hover { background: var(--accent); color: var(--fg-on-accent); }
.qd-row { display: flex; gap: 6px; flex-wrap: wrap; }
.qd-field {
  display: inline-flex; align-items: center; gap: 4px;
  flex: 1 1 104px; min-width: 0;
  padding: 4px 7px;
  border-radius: var(--r-sm);
  background: var(--bg-card);
  border: 1px solid var(--border);
  color: var(--fg-secondary);
}
.qd-field:focus-within { border-color: var(--accent); color: var(--accent); }
.qd-input {
  border: none; outline: none; background: transparent;
  font-size: var(--fs-xs); color: var(--fg-text);
  font-family: inherit;
  width: 100%; min-width: 0;
}
.qd-input::-webkit-calendar-picker-indicator { opacity: 0.45; cursor: pointer; }
.qd-field:hover ::-webkit-calendar-picker-indicator { opacity: 0.8; }
.qd-clear {
  margin-top: 8px;
  width: 100%;
  padding: 5px;
  border: none; border-radius: var(--r-sm);
  background: transparent;
  color: var(--fg-tertiary);
  font-size: var(--fs-xs);
  font-family: inherit;
  cursor: pointer;
}
.qd-clear:hover { background: var(--bg-hover); color: var(--danger); }
.qd-hint {
  margin-top: 8px;
  padding: 0 2px;
  font-size: var(--fs-xs);
  color: var(--fg-tertiary);
  line-height: 1.5;
}

.qhint-row { display: flex; align-items: center; padding: 5px 14px 2px; min-height: 20px; }
.qhint { font-size: var(--fs-xs); color: var(--accent); font-weight: 500; }
.qhint.dim { color: var(--fg-tertiary); font-weight: 400; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ---------- pomodoro shortcut: a small card in the title bar ---------- */
.qpomo {
  /* the tomato card's own accents — red for focus, green for a break */
  --pomo-accent: #e5484d;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;              /* the same height as the header row */
  padding: 0 4px 0 3px;
  border-radius: var(--r-full);
  border: 1px solid var(--border);
  background: var(--bg-card);
  flex-shrink: 0;
  -webkit-app-region: no-drag;
  transition: border var(--t-fast), box-shadow var(--t-fast);
}
.qpomo.live {
  border-color: color-mix(in srgb, var(--pomo-accent) 55%, var(--border));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--pomo-accent) 14%, transparent);
}
.qpomo.brk { --pomo-accent: #3fae5a; }

.qpomo-tomato {
  width: 18px; height: 18px;
  flex-shrink: 0;
  padding: 0; border: none; background: transparent;
  cursor: pointer;
  display: block;
  transition: transform var(--t-fast);
}
.qpomo-tomato:hover { transform: scale(1.08); }
.qpomo-tomato img { width: 100%; height: 100%; object-fit: contain; display: block; }
.qpomo-dot {
  display: block;
  width: 15px; height: 15px;
  margin: 1.5px;
  border-radius: var(--r-full);
  background: var(--pomo-accent);
}

.qpomo-clock {
  font-size: 11px;
  font-weight: 700;
  color: var(--fg-text);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.2px;
  white-space: nowrap;
  min-width: 30px;
  text-align: center;
}

.qpomo-btn {
  width: 17px; height: 17px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  border-radius: var(--r-full);
  background: var(--pomo-accent);
  color: #fff;
  cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  transition: filter var(--t-fast), transform var(--t-fast);
}
.qpomo-btn:hover { filter: brightness(1.08); transform: scale(1.07); }
.qpomo-btn:active { transform: scale(0.94); }

.qbody { flex: 1; overflow-y: auto; padding: 6px 8px 4px; min-height: 0; display: flex; flex-direction: column; align-items: stretch; }
.qsec-block { display: flex; flex-direction: column; }
.qsect { padding: 8px 8px 4px; display: flex; align-items: center; gap: 8px; }
.qsect-label {
  font-size: var(--fs-xs); font-weight: 600;
  color: var(--fg-tertiary);
  text-transform: uppercase; letter-spacing: 0.4px;
  flex-shrink: 0;
}
.qempty { padding: 16px 12px; text-align: center; color: var(--fg-tertiary); font-size: var(--fs-sm); }

.qrow { display: flex; flex-direction: column; }
.qtask, .qnote {
  display: flex; align-items: flex-start; gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--fg-text);
  text-align: left;
  font-family: inherit;
  transition: background var(--t-fast);
}
.qtask:hover, .qnote:hover { background: var(--bg-hover); }
.qtask.open, .qnote.open { background: var(--bg-hover); }
.qcheck {
  width: 16px; height: 16px;
  padding: 0;
  border: 1.5px solid var(--fg-tertiary);
  border-radius: var(--r-full);
  background: transparent;
  display: flex; align-items: center; justify-content: center;
  color: transparent;
  flex-shrink: 0;
  margin-top: 2px;
  transition: all var(--t-fast);
  cursor: pointer;
}
.qtask:hover .qcheck { border-color: var(--success); color: var(--success); }
.qtask-main {
  flex: 1; min-width: 0;
  display: flex; flex-direction: column; gap: 3px;
  border: none; background: transparent;
  padding: 0; text-align: left;
  color: inherit; font-family: inherit;
  cursor: pointer;
}
.qtask-title {
  font-size: var(--fs-sm);
  /* the planned list is the focus of the panel — make it read at a glance */
  font-weight: 800;
  letter-spacing: -0.1px;
  line-height: 1.4;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.qtask-tags, .qn-tags { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.qtag {
  display: inline-flex; align-items: center; gap: 3px;
  padding: 1px 6px;
  border-radius: var(--r-full);
  background: var(--bg-hover);
  color: var(--fg-tertiary);
  font-size: 10px;
  line-height: 1.6;
  white-space: nowrap;
}
.qtag[data-kind="today"] { background: var(--theme-orange-soft); color: var(--theme-orange); }
.qtag[data-kind="overdue"] { background: var(--theme-red-soft); color: var(--theme-red); }
.qtag[data-kind="tomorrow"] { background: var(--theme-yellow-soft); color: var(--theme-yellow); }
.qtag[data-kind="future"] { background: var(--theme-blue-soft); color: var(--theme-blue); }
.qtag.star { background: var(--theme-crimson-soft); color: var(--theme-crimson); }
.qtag.bell { background: var(--theme-purple-soft); color: var(--theme-purple); }
.qtag.dim { background: transparent; }
.qtag.date { background: var(--bg-hover); color: var(--fg-tertiary); }
.qtask-more {
  margin-top: 3px;
  padding: 6px 8px;
  border-left: 2px solid var(--border);
  border-radius: 0 var(--r-sm) var(--r-sm) 0;
  background: var(--bg-card);
}
.qtask-note {
  font-size: var(--fs-xs);
  line-height: 1.6;
  color: var(--fg-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  display: block;
  max-height: 130px;
  overflow-y: auto;
}
.qtask-note.dim { color: var(--fg-tertiary); font-style: italic; }
/* the expanded body renders the note's RTF-derived HTML */
.qrich :deep(p) { margin: 0 0 4px; }
.qrich :deep(p:last-child) { margin-bottom: 0; }
.qrich :deep(ul), .qrich :deep(ol) { margin: 0 0 4px; padding-left: 1.3em; }
.qrich :deep(ul:last-child), .qrich :deep(ol:last-child) { margin-bottom: 0; }
.qrich :deep(li) { margin: 0 0 2px; }
.qrich :deep(b), .qrich :deep(strong) { font-weight: 700; }
.qrich :deep(img) { max-width: 100%; border-radius: 6px; margin: 2px 0; }
.qcaret {
  color: var(--fg-tertiary);
  flex-shrink: 0;
  opacity: 0.5;
  margin-top: 2px;
  cursor: pointer;
  transition: transform var(--t-fast), opacity var(--t-fast);
}
.qcaret.open { transform: rotate(90deg); opacity: 1; }

.notes-head .qnf {
  margin-left: auto;
  display: flex; align-items: center; gap: 8px;
  background: var(--bg-hover);
  border-radius: var(--r-full);
  padding: 2px 10px;
  min-width: 0;
}
.qnf-ico { color: var(--fg-tertiary); flex-shrink: 0; }
.qnf-input {
  border: none; outline: none; background: transparent;
  font-size: var(--fs-xs); color: var(--fg-text); font-family: inherit;
  width: 110px; min-width: 0;
}
.qnote { align-items: flex-start; }
.qn-ico {
  width: 20px; height: 20px;
  border-radius: 6px;
  display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0;
  margin-top: 1px;
}
.qnote[data-color="yellow"] .qn-ico { background: var(--theme-yellow-soft); color: var(--theme-yellow); }
.qnote[data-color="green"] .qn-ico { background: var(--theme-green-soft); color: var(--theme-green); }
.qnote[data-color="blue"] .qn-ico { background: var(--theme-blue-soft); color: var(--theme-blue); }
.qnote[data-color="pink"] .qn-ico { background: var(--theme-pink-soft); color: var(--theme-pink); }
.qnote[data-color="purple"] .qn-ico { background: var(--theme-purple-soft); color: var(--theme-purple); }
.qnote[data-color="orange"] .qn-ico { background: var(--theme-orange-soft); color: var(--theme-orange); }
.qn-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.qn-title {
  /* note titles stay regular — only the planned tasks are emphasised */
  font-size: var(--fs-sm); font-weight: 400;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.qopen-btn {
  display: inline-flex; align-items: center; gap: 4px;
  margin-top: 6px;
  padding: 3px 9px;
  border: none; border-radius: var(--r-sm);
  background: var(--bg-hover);
  color: var(--fg-secondary);
  font-size: var(--fs-xs);
  font-family: inherit;
  cursor: pointer;
}
.qopen-btn:hover { background: var(--accent); color: var(--fg-on-accent); }

.qfoot {
  display: flex; align-items: center; justify-content: center; gap: 6px;
  margin: 6px 10px 10px;
  padding: 9px;
  border: none;
  border-radius: var(--r-md);
  background: var(--bg-hover);
  color: var(--fg-secondary);
  font-size: var(--fs-sm);
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
  transition: background var(--t-fast), color var(--t-fast);
  flex-shrink: 0;
}
.qfoot:hover { background: var(--accent); color: var(--fg-on-accent); }

/* ---------- the "created" confirmation ---------- */
.qtoast-wrap {
  position: absolute;
  left: 0; right: 0;
  bottom: 56px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  pointer-events: none;
  z-index: 50;
}
.qtoast {
  display: inline-flex; align-items: center; gap: 5px;
  max-width: calc(100% - 24px);
  padding: 6px 12px;
  border-radius: var(--r-full);
  background: var(--bg-card);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-pop);
  color: var(--fg-text);
  font-size: var(--fs-xs);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  animation: qtoast-in var(--t-fast) var(--ease);
}
.qtoast svg { color: var(--success); flex-shrink: 0; }
.qtoast.leaving { opacity: 0; transform: translateY(6px); transition: opacity 200ms var(--ease), transform 200ms var(--ease); }
@keyframes qtoast-in {
  from { opacity: 0; transform: translateY(8px) scale(0.97); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
</style>
