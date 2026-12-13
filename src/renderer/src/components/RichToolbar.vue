<script setup>
/**
 * The rich-text toolbar shared by the note editors (the side panel and the
 * sticky popup).
 *
 * All buttons act on the editor's current selection, so they use
 * `@mousedown.prevent` — the default mousedown would move the caret into
 * the button and lose the selection.
 */
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import { t } from '../i18n'
import { NOTE_COLOR_HEX, askConfirm, toast } from '../store'
import { List, ListOrdered, Sigma, RefreshCw, Mic, Volume2, Copy, Trash2 } from 'lucide-vue-next'
import { toggleFormat, applyTextColor, bumpFontSize } from '../lib/editor-tools'
import { insertMath, renderMath, mathSource, MATH_CLASS, ZWSP } from '../lib/math'
import { speech, toggleDictation, toggleSpeech, stopDictation, stopSpeech } from '../lib/speech'

const props = defineProps({
  editor: { type: Object, required: true },
  // the note's own colours (the sticky popup can switch its background)
  noteColors: { type: Array, default: () => [] },
  noteColor: { type: String, default: '' },
  // read aloud: the note's title is read before its content
  speechTitle: { type: String, default: '' }
})

const emit = defineEmits(['note-color', 'reset', 'changed'])
const mathInput = ref(null)

const colorOpen = ref(false)
const noteColorOpen = ref(false)
/** is the caret inside a list? (the button then shows its active state) */
const listState = ref({ ul: false, ol: false })

/** the palette — the app's own hues plus the essentials */
const COLORS = [
  '#d84f35', '#e0782f', '#c99a1e', '#4f9d4f', '#2f8f8a',
  '#3f6df2', '#7a5af0', '#a64fa8', '#5a6478', '#1f2430'
]

function fmt(cmd) {
  toggleFormat(props.editor, cmd)
}
function smaller() {
  bumpFontSize(props.editor, -1)
}
function larger() {
  bumpFontSize(props.editor, 1)
}
function pick(c) {
  applyTextColor(props.editor, c)
  colorOpen.value = false
}
function reset() {
  // the parent asks for a confirmation first
  emit('reset')
}

/* ---------- the formula ---------- */
const mathOpen = ref(false)
const mathTex = ref('')
const mathError = ref('')
const mathPreview = ref(null)
/** the formula that is being edited (null = a new one) */
const mathEditing = ref(null)
/** a formula on its own line (`$$…$$`) instead of inside the text */
const mathDisplay = ref(false)
/** where the floating editor sits */
const mathRect = ref({ top: 0, left: 0, width: 268 })
const mathBtn = ref(null)

/** put a floating popover under a button (above it when the window is short) */
function placePopover(btn, width, height) {
  const b = btn?.getBoundingClientRect()
  if (!b) return { top: 0, left: 0, width }
  const w = Math.min(width, window.innerWidth - 24)
  const below = b.bottom + height + 12 <= window.innerHeight || b.bottom < window.innerHeight / 2
  return {
    width: w,
    top: below ? b.bottom + 6 : Math.max(12, b.top - height - 6),
    left: Math.max(12, Math.min(b.right - w, window.innerWidth - w - 12))
  }
}

function openMath() {
  mathOpen.value = !mathOpen.value
  if (!mathOpen.value) return
  newMath()
}

/** where the formula goes: the popover takes the focus, and with it the
 *  caret of the editor — a formula typed as `$$` would land at the start */
const mathRange = ref(null)

/** a new formula (the Σ button, or `$$` typed at the start of a line) */
function newMath({ display = false, tex = '' } = {}) {
  const sel = window.getSelection()
  mathRange.value = sel && sel.rangeCount === 1 && props.editor?.contains(sel.anchorNode)
    ? sel.getRangeAt(0).cloneRange()
    : null
  mathOpen.value = true
  mdOpen.value = false
  mathEditing.value = null
  mathDisplay.value = !!display
  mathTex.value = tex
  mathError.value = ''
  mathPreview.value = null
  mathRect.value = placePopover(mathBtn.value, 268, 190)
  nextTick(() => mathInput.value?.focus())
}

/** edit an existing formula (double click on it) */
function editMath(el) {
  mathEditing.value = el
  mathOpen.value = true
  mathTex.value = mathSource(el)
  mathDisplay.value = el.dataset.display === 'block'
  mathError.value = ''
  mathRect.value = placePopover(mathBtn.value, 268, 190)
  nextTick(() => mathInput.value?.focus())
  onMathInput()
}
function onMathInput() {
  mathError.value = ''
  const tex = mathTex.value.trim()
  if (!tex) { mathPreview.value = null; return }
  const div = document.createElement('div')
  if (!renderMath(div, tex)) {
    mathError.value = t('edit.mathError')
    mathPreview.value = null
    return
  }
  mathPreview.value = div.innerHTML
}
function confirmMath() {
  const tex = mathTex.value.trim()
  if (!tex) return
  const editing = mathEditing.value
  if (editing) {
    // replace the formula in place
    if (mathDisplay.value) editing.dataset.display = 'block'
    else delete editing.dataset.display
    renderMath(editing, tex)
    editing.dispatchEvent(new Event('input', { bubbles: true }))
  } else {
    // the caret is gone (the focus was in the popover): back to where it was
    const sel = window.getSelection()
    const range = mathRange.value
    if (range && props.editor && !(sel && sel.rangeCount && props.editor.contains(sel.anchorNode)) &&
        range.startContainer.isConnected && props.editor.contains(range.startContainer)) {
      props.editor.focus()
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
    insertMath(props.editor, tex, mathDisplay.value)
  }
  mathRange.value = null
  mathOpen.value = false
  mathTex.value = ''
  mathPreview.value = null
  mathEditing.value = null
  emit('changed')
}

/** remove a formula from the note (the user asked for it) */
function removeMath(el) {
  if (!el || !props.editor?.contains(el)) return false
  // the zero-width helper behind the formula goes with it
  const next = el.nextSibling
  el.remove()
  if (next && next.nodeType === 3 && next.data === ZWSP) next.remove()
  // the caret goes where the formula was
  const sel = window.getSelection()
  const range = document.createRange()
  range.setStartBefore(el)
  range.collapse(true)
  sel?.removeAllRanges()
  sel?.addRange(range)
  props.editor.dispatchEvent(new Event('input', { bubbles: true }))
  emit('changed')
  return true
}

/** the delete button of the formula editor — the user confirms it */
async function onDeleteMath() {
  const editing = mathEditing.value
  if (!editing) return
  const ok = await askConfirm({
    title: t('edit.mathDeleteTitle'),
    message: t('edit.mathDeleteMessage'),
    ok: t('edit.mathDelete'),
    danger: true
  })
  if (!ok) return
  removeMath(editing)
  mathOpen.value = false
  mathEditing.value = null
  mathTex.value = ''
  mathPreview.value = null
  mathRange.value = null
}

/* ---- the context menu of a formula ---- */
const mathMenu = ref({ open: false, x: 0, y: 0, el: null })
function onEditorContextmenu(e) {
  const ed = props.editor
  if (!ed) return
  const math = e.target?.closest?.(`.${MATH_CLASS}`)
  if (!math || !ed.contains(math)) return
  // the formula's own menu — the app's menu (the wallpaper) must not open
  e.preventDefault()
  e.stopPropagation()
  mathMenu.value = { open: true, x: e.clientX, y: e.clientY, el: math }
}
function closeMathMenu() { mathMenu.value = { open: false, x: 0, y: 0, el: null } }
function onMathMenuEdit() {
  const el = mathMenu.value.el
  closeMathMenu()
  if (el) editMath(el)
}
function onMathMenuCopy() {
  const el = mathMenu.value.el
  closeMathMenu()
  if (!el) return
  navigator.clipboard?.writeText(mathSource(el)).then(
    () => toast(t('edit.mathCopied')),
    () => toast(t('edit.mathCopyFailed'))
  )
}
async function onMathMenuDelete() {
  const el = mathMenu.value.el
  closeMathMenu()
  if (!el) return
  const ok = await askConfirm({
    title: t('edit.mathDeleteTitle'),
    message: t('edit.mathDeleteMessage'),
    ok: t('edit.mathDelete'),
    danger: true
  })
  if (!ok) return
  removeMath(el)
}

/** the list commands + the active state */
function toggleList(cmd) {
  props.editor?.focus()
  document.execCommand(cmd, false, null)
  refreshListState()
  props.editor?.dispatchEvent(new Event('input', { bubbles: true }))
}
function refreshListState() {
  const ed = props.editor
  const sel = window.getSelection()
  // the state is only meaningful while the caret is inside the editor
  const inside = !!(ed && sel && sel.rangeCount && ed.contains(sel.anchorNode))
  if (!inside) {
    listState.value = { ul: false, ol: false }
    return
  }
  try {
    listState.value = {
      ul: document.queryCommandState('insertUnorderedList'),
      ol: document.queryCommandState('insertOrderedList')
    }
  } catch {
    listState.value = { ul: false, ol: false }
  }
}
defineExpose({
    refreshListState,
    editMath,
    newMath,
    /** the formula popover holds the focus, but the editor's caret is still
     *  spoken for: the formula goes in where the caret was */
    popoverOpen: () => mathOpen.value
  })
/** the note's background colour (the sticky popup) */
function pickNoteColor(c) {
  noteColorOpen.value = false
  emit('note-color', c)
}

/* ---------- the Markdown cheat sheet ---------- */
const mdOpen = ref(false)
const mdBtn = ref(null)
const mdRect = ref({ top: 0, left: 0, width: 248 })
/** the syntax the editors understand (lib/markdown-rules.js) */
const MD_ROWS = [
  { code: '#  ##  ###', what: 'mdHeading' },
  { code: '**文字**', what: 'bold' },
  { code: '*文字*', what: 'italic' },
  { code: '~~文字~~', what: 'strike' },
  { code: '==文字==', what: 'highlight' },
  { code: '`代码`', what: 'mdInlineCode' },
  { code: '``` + ⏎', what: 'mdCodeBlock' },
  { code: '> + 空格', what: 'mdQuote' },
  { code: '-  1.  + 空格', what: 'mdList' },
  { code: '- [ ] + 空格', what: 'mdTask' },
  { code: '[文字](链接)', what: 'mdLink' },
  { code: '--- + ⏎', what: 'mdRule' },
  { code: '$x^2$   $$x^2$$', what: 'mdMath' },
  { code: '\\*', what: 'mdEscape' }
]
function toggleMd() {
  mdOpen.value = !mdOpen.value
  if (mdOpen.value) {
    mathOpen.value = false
    mdRect.value = placePopover(mdBtn.value, 252, 330)
  }
}

/* ---------- speech ---------- */
const listeningHere = computed(() => speech.listening && speech.listener === props.editor)
const speakingHere = computed(() => speech.speaking && speech.reader === props.editor)
/** the progress hint under the two speech buttons */
const speechHere = computed(() => listeningHere.value || speakingHere.value)
const speechBtn = ref(null)
const speechRect = ref({ top: 0, left: 0 })
/** mm:ss of the time the microphone has been open */
const elapsed = computed(() => {
  const s = Math.max(0, Math.floor(speech.seconds))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
})
/** where the hint sits: under the buttons, right-aligned with them */
function placeSpeech() {
  const b = speechBtn.value?.getBoundingClientRect()
  if (!b) return
  const w = 196
  const h = 34
  const left = Math.max(12, Math.min(b.right - w, window.innerWidth - w - 12))
  const below = b.bottom + h + 12 <= window.innerHeight || b.bottom < window.innerHeight / 2
  speechRect.value = { top: below ? b.bottom + 6 : Math.max(12, b.top - h - 6), left }
}
watch(speechHere, (on) => {
  if (!on) return
  nextTick(placeSpeech)
})
function onMic() {
  // the microphone belongs to one editor: a click elsewhere moves it
  if (speech.listening && !listeningHere.value) stopDictation()
  else toggleDictation(props.editor)
}
function onSpeaker() {
  if (speech.speaking && !speakingHere.value) stopSpeech()
  else toggleSpeech(props.editor, { title: props.speechTitle })
}

function onOutside(e) {
  if (colorOpen.value && !e.target.closest('.rt-color-anchor')) colorOpen.value = false
  if (noteColorOpen.value && !e.target.closest('.rt-note-anchor')) noteColorOpen.value = false
  if (mathOpen.value && !e.target.closest('.rt-math-anchor') && !e.target.closest('.rt-math-pop')) mathOpen.value = false
  if (mdOpen.value && !e.target.closest('.rt-md-anchor') && !e.target.closest('.rt-md-pop')) mdOpen.value = false
}
onMounted(() => {
  document.addEventListener('mousedown', onOutside)
  // the list buttons show whether the caret sits inside a list
  document.addEventListener('selectionchange', refreshListState)
  document.addEventListener('keyup', refreshListState)
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onOutside)
  document.removeEventListener('selectionchange', refreshListState)
  document.removeEventListener('keyup', refreshListState)
  editorOff?.()
  editorOff = null
})

/* the right click on a formula opens its menu */
let editorOff = null
watch(() => props.editor, (el) => {
  editorOff?.()
  editorOff = null
  if (!el?.addEventListener) return
  el.addEventListener('contextmenu', onEditorContextmenu)
  editorOff = () => el.removeEventListener('contextmenu', onEditorContextmenu)
}, { immediate: true })
</script>

<template>
  <div class="rt-toolbar">
    <button class="rt-btn" :aria-label="t('edit.bold')" :title="t('edit.bold')" @mousedown.prevent="fmt('bold')"><b>B</b></button>
    <button class="rt-btn" :aria-label="t('edit.italic')" :title="t('edit.italic')" @mousedown.prevent="fmt('italic')"><i>I</i></button>
    <button class="rt-btn" :aria-label="t('edit.underline')" :title="t('edit.underline')" @mousedown.prevent="fmt('underline')"><u>U</u></button>
    <button class="rt-btn" :aria-label="t('edit.strike')" :title="t('edit.strike')" @mousedown.prevent="fmt('strikeThrough')"><s>S</s></button>

    <span class="rt-sep"></span>

    <button class="rt-btn rt-size" :aria-label="t('edit.fontSmaller')" :title="t('edit.fontSmaller')" @mousedown.prevent="smaller">A&minus;</button>
    <button class="rt-btn rt-size" :aria-label="t('edit.fontLarger')" :title="t('edit.fontLarger')" @mousedown.prevent="larger">A+</button>

    <span class="rt-sep"></span>

    <div class="rt-color-anchor">
      <button
        class="rt-btn rt-color-btn"
        :aria-label="t('edit.fontColor')"
        :title="t('edit.fontColor')"
        @mousedown.prevent="colorOpen = !colorOpen"
      >
        <span class="rt-color-mark">A</span>
        <span class="rt-color-bar"></span>
      </button>
      <!-- the palette is right-aligned with its button, so it never runs out
           of the (narrow) panel -->
      <div v-if="colorOpen" class="popover rt-color-pop" @mousedown.stop>
        <div class="rt-swatches">
          <button
            v-for="c in COLORS"
            :key="c"
            class="rt-swatch"
            :style="{ background: c }"
            :aria-label="c"
            :title="c"
            @mousedown.prevent="pick(c)"
          ></button>
        </div>
        <label class="rt-custom">
          <input type="color" value="#3f6df2" @mousedown.stop @input="pick($event.target.value)" />
          <span>{{ t('edit.customColor') }}</span>
        </label>
      </div>
    </div>

    <!-- the note's own background colour -->
    <div v-if="noteColors.length" class="rt-note-anchor">
      <button
        class="rt-btn rt-color-btn"
        :aria-label="t('edit.noteColor')"
        :title="t('edit.noteColor')"
        @mousedown.prevent="noteColorOpen = !noteColorOpen"
      >
        <span class="rt-color-mark rt-mark-note">▤</span>
        <span class="rt-color-bar" :style="{ background: noteColor || 'var(--bg-hover)' }"></span>
      </button>
      <div v-if="noteColorOpen" class="popover rt-color-pop" @mousedown.stop>
        <div class="rt-swatches rt-note-swatches">
          <button
            v-for="c in noteColors"
            :key="c"
            class="rt-swatch rt-note-swatch"
            :data-color="c"
            :class="{ on: c === noteColor }"
            :style="{ background: NOTE_COLOR_HEX[c] || 'var(--bg-hover)' }"
            :aria-label="c"
            :title="c"
            @mousedown.prevent="pickNoteColor(c)"
          ></button>
        </div>
      </div>
    </div>

    <!-- the lists — the same icons as the detail panel -->
    <button
      class="rt-btn"
      :class="{ on: listState.ul }"
      :aria-label="t('edit.listUnordered')"
      :title="t('edit.listUnordered')"
      @mousedown.prevent="toggleList('insertUnorderedList')"
    ><List :size="13" /></button>
    <button
      class="rt-btn"
      :class="{ on: listState.ol }"
      :aria-label="t('edit.listOrdered')"
      :title="t('edit.listOrdered')"
      @mousedown.prevent="toggleList('insertOrderedList')"
    ><ListOrdered :size="13" /></button>

    <!-- the formula -->
    <div class="rt-math-anchor">
      <button
        ref="mathBtn"
        class="rt-btn"
        :class="{ on: mathOpen }"
        :aria-label="t('edit.math')"
        :title="t('edit.math')"
        @mousedown.prevent="openMath"
      ><Sigma :size="14" /></button>
    </div>

    <!-- the Markdown cheat sheet -->
    <div class="rt-md-anchor">
      <button
        ref="mdBtn"
        class="rt-btn"
        :class="{ on: mdOpen }"
        :aria-label="t('edit.markdown')"
        :title="t('edit.markdown')"
        @mousedown.prevent="toggleMd"
      >
        <!-- the Markdown mark: a frame with an M and a down arrow -->
        <svg class="rt-md-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="2.5" y="4" width="19" height="16" rx="3" />
          <path d="M6.5 16V8.5l3 3.8 3-3.8V16" />
          <path d="M16.5 9.5v5" />
          <path d="M14.4 12.4l2.1 2.1 2.1-2.1" />
        </svg>
      </button>
    </div>

    <!-- reset the character formatting -->
    <button class="rt-btn" :aria-label="t('edit.resetStyle')" :title="t('edit.resetStyle')" @mousedown.prevent="reset">
      <RefreshCw :size="14" />
    </button>

    <span class="rt-sep"></span>

    <!-- speech: dictate, read aloud -->
    <div ref="speechBtn" class="rt-speech-anchor">
      <button
        class="rt-btn rt-mic"
        :class="{ on: listeningHere }"
        :style="{ '--lv': speech.level.toFixed(2) }"
        :disabled="!speech.iatConfigured"
        :aria-label="listeningHere ? t('speech.stopDictation') : t('speech.dictate')"
        :title="speech.iatConfigured ? (listeningHere ? t('speech.stopDictation') : t('speech.dictate')) : t('speech.errNoRecognitionKeys')"
        @mousedown.prevent="onMic"
      ><Mic :size="13" /></button>
      <button
        class="rt-btn"
        :class="{ on: speakingHere, busy: speech.speaking && speech.loading && speech.reader === editor }"
        :disabled="!speech.ttsConfigured"
        :aria-label="speakingHere ? t('speech.stopReading') : t('speech.readAloud')"
        :title="speech.ttsConfigured ? (speakingHere ? t('speech.stopReading') : t('speech.readAloud')) : t('speech.errNoSynthesisKeys')"
        @mousedown.prevent="onSpeaker"
      ><Volume2 :size="13" /></button>
    </div>

    <!-- the editors add their own extras -->
    <slot></slot>
  </div>

  <!-- the progress of the speech (it floats: the panel is narrow and its
       overflow would clip it) -->
  <Teleport to="body">
    <div
      v-if="speechHere"
      class="rt-speech-pop"
      :class="{ listen: listeningHere, read: speakingHere }"
      :style="{ top: speechRect.top + 'px', left: speechRect.left + 'px' }"
      @mousedown.stop
    >
      <div class="rt-speech-row">
        <template v-if="listeningHere">
          <span class="rt-speech-dot" :class="{ wait: speech.finalizing }"></span>
          <span class="rt-speech-label">{{ speech.finalizing ? t('speech.finalizing') : t('speech.listening') }}</span>
          <span class="rt-speech-time">{{ elapsed }}</span>
        </template>
        <template v-else>
          <Volume2 :size="12" class="rt-speech-icon" />
          <span class="rt-speech-label">{{ speech.loading ? t('speech.preparing') : t('speech.reading') }}</span>
          <span v-if="speech.chunks" class="rt-speech-count">{{ t('speech.sentence', { n: speech.chunk || 1, total: speech.chunks }) }}</span>
        </template>
      </div>
      <span class="rt-speech-meter"><i :style="{ width: Math.round((listeningHere ? speech.level : speech.progress) * 100) + '%' }"></i></span>
    </div>
  </Teleport>

  <!-- the formula editor floats above everything (the panel is narrow and
       its overflow would clip a popover) -->
  <Teleport to="body">
    <div
      v-if="mathOpen"
      class="popover rt-math-pop"
      :style="{ top: mathRect.top + 'px', left: mathRect.left + 'px', width: mathRect.width + 'px' }"
      @mousedown.stop
    >
      <div class="rt-pop-head">
        <span class="rt-math-label">{{ mathEditing ? t('edit.mathEdit') : t('edit.math') }}</span>
        <span class="rt-seg">
          <button class="rt-seg-btn" :class="{ on: !mathDisplay }" @mousedown.prevent="mathDisplay = false">{{ t('edit.mathInline') }}</button>
          <button class="rt-seg-btn" :class="{ on: mathDisplay }" @mousedown.prevent="mathDisplay = true">{{ t('edit.mathBlock') }}</button>
        </span>
      </div>
      <input
        ref="mathInput"
        v-model="mathTex"
        class="rt-math-input"
        :placeholder="t('edit.mathPlaceholder')"
        spellcheck="false"
        @input="onMathInput"
        @keydown.enter.prevent="confirmMath"
        @keydown.esc="mathOpen = false"
      />
      <!-- the source is the formula itself — the `$` are only the markdown
           delimiters around it -->
      <div class="rt-math-hint">{{ t('edit.mathSourceHint') }}</div>
      <div v-if="mathPreview" class="rt-math-preview" v-html="mathPreview"></div>
      <div v-if="mathError" class="rt-math-error">{{ mathError }}</div>
      <div class="rt-math-actions">
        <button
          v-if="mathEditing"
          class="rt-math-btn danger"
          :aria-label="t('edit.mathDelete')"
          @mousedown.prevent="onDeleteMath"
        ><Trash2 :size="13" /> {{ t('edit.mathDelete') }}</button>
        <span class="rt-math-spacer"></span>
        <button class="rt-math-btn" @mousedown.prevent="mathOpen = false">{{ t('misc.cancel') }}</button>
        <button class="rt-math-btn primary" :disabled="!mathTex.trim()" @mousedown.prevent="confirmMath">{{ t('edit.mathInsert') }}</button>
      </div>
    </div>
  </Teleport>

  <!-- the menu of a formula (right click) -->
  <Teleport to="body">
    <div v-if="mathMenu.open" class="ctx-backdrop" @click="closeMathMenu" @contextmenu.prevent="closeMathMenu">
      <div class="popover ctx" :style="{ left: mathMenu.x + 'px', top: mathMenu.y + 'px' }" @click.stop>
        <button class="pop-item" @click="onMathMenuEdit"><Sigma :size="15" /> {{ t('edit.mathEdit') }}</button>
        <button class="pop-item" @click="onMathMenuCopy"><Copy :size="15" /> {{ t('edit.mathCopy') }}</button>
        <button class="pop-item danger" @click="onMathMenuDelete"><Trash2 :size="15" /> {{ t('edit.mathDelete') }}</button>
      </div>
    </div>
  </Teleport>

  <!-- the Markdown cheat sheet -->
  <Teleport to="body">
    <div
      v-if="mdOpen"
      class="popover rt-md-pop"
      :style="{ top: mdRect.top + 'px', left: mdRect.left + 'px', width: mdRect.width + 'px' }"
      @mousedown.stop
    >
      <div class="rt-math-label">{{ t('edit.markdown') }}</div>
      <div class="rt-md-grid">
        <template v-for="row in MD_ROWS" :key="row.what">
          <code class="rt-md-code">{{ row.code }}</code>
          <span class="rt-md-what">{{ t('edit.' + row.what) }}</span>
        </template>
      </div>
      <div class="rt-md-hint">{{ t('edit.mdHint') }}</div>
    </div>
  </Teleport>
</template>

<style scoped>
.rt-toolbar {
  display: flex;
  align-items: center;
  gap: 1px;
  padding: 4px 0;
  flex-wrap: wrap;
  row-gap: 4px;
}
.rt-btn {
  min-width: 24px;
  height: 24px;
  padding: 0 4px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--fg-tertiary);
  cursor: pointer;
  font-size: 12px;
  font-family: inherit;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background var(--t-fast), color var(--t-fast), border var(--t-fast);
}
.rt-btn:hover { background: var(--bg-hover); color: var(--fg-text); border-color: var(--divider); }
/* the active state (the caret is inside a list) */
.rt-btn.on { background: var(--bg-active); color: var(--fg-text); border-color: var(--divider); }
.rt-btn:active { background: var(--bg-active); }
.rt-btn:disabled { opacity: 0.35; cursor: default; }
.rt-btn:disabled:hover { background: transparent; color: var(--fg-tertiary); border-color: transparent; }
.rt-size { font-weight: 700; letter-spacing: -0.3px; }
.rt-sep {
  width: 1px;
  height: 14px;
  background: var(--divider);
  margin: 0 2px;
  flex-shrink: 0;
}

/* the microphone while it listens: red, and it breathes with the voice */
.rt-mic.on {
  color: #fff;
  background: var(--danger);
  border-color: var(--danger);
}
.rt-mic.on:hover { background: var(--danger); color: #fff; }
.rt-mic.on::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: 6px;
  box-shadow: 0 0 0 0 color-mix(in srgb, var(--danger) 60%, transparent);
  animation: rt-mic-pulse 1.4s ease-out infinite;
}
.rt-mic { position: relative; }
.rt-mic.on svg { transform: scale(calc(1 + var(--lv, 0) * 0.12)); }
/* a reading that still waits for its first audio */
.rt-btn.busy svg { animation: rt-busy 0.9s ease-in-out infinite; }
@keyframes rt-mic-pulse {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--danger) calc(30% + var(--lv, 0) * 55%), transparent); }
  100% { box-shadow: 0 0 0 calc(5px + var(--lv, 0) * 5px) transparent; }
}
@keyframes rt-busy {
  0%, 100% { opacity: 0.35; }
  50% { opacity: 1; }
}

/* ---- the progress of the speech ---- */
.rt-speech-anchor { position: relative; display: inline-flex; gap: 1px; }
.rt-speech-pop {
  position: fixed;
  z-index: 320;
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 196px;
  padding: 7px 10px;
  border: 1px solid var(--divider);
  border-radius: var(--r-md);
  background: var(--bg-card);
  color: var(--fg-text);
  font-size: var(--fs-xs);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.14);
  pointer-events: none;
}
.rt-speech-row { display: flex; align-items: center; gap: 7px; }
.rt-speech-label { white-space: nowrap; color: var(--fg-secondary); }
.rt-speech-time {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--fg-tertiary);
  margin-left: auto;
}
/* the microphone: a red dot that breathes */
.rt-speech-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--danger);
  flex: none;
  animation: rt-speech-pulse 1.2s ease-in-out infinite;
}
.rt-speech-dot.wait { background: var(--fg-tertiary); animation: rt-busy 0.9s ease-in-out infinite; }
.rt-speech-icon { color: var(--accent); flex: none; }
.rt-speech-count { color: var(--fg-tertiary); font-size: 11px; white-space: nowrap; }
/* the bar: the loudness while listening, the progress while reading */
.rt-speech-meter {
  width: 100%;
  height: 3px;
  border-radius: 2px;
  background: var(--bg-hover);
  overflow: hidden;
  flex: none;
}
.rt-speech-meter i {
  display: block;
  height: 100%;
  width: 0;
  border-radius: 2px;
  background: var(--accent);
  transition: width 120ms linear;
}
.rt-speech-pop.listen .rt-speech-meter i { background: var(--danger); transition: width 90ms linear; }
@keyframes rt-speech-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.8); }
}

/* the colour button shows an "A" with a colour bar underneath */
.rt-color-anchor { position: relative; display: inline-flex; }
.rt-color-btn { flex-direction: column; gap: 0; padding: 2px 5px; }
.rt-color-mark { font-size: 11px; line-height: 1; font-weight: 700; }
.rt-color-bar {
  width: 14px;
  height: 3px;
  margin-top: 1px;
  border-radius: 2px;
  background: linear-gradient(90deg, #d84f35, #e0782f, #c99a1e, #4f9d4f, #2f8f8a, #3f6df2, #7a5af0, #a64fa8);
}
.rt-color-pop {
  top: 30px;
  right: 0;          /* right-aligned with the button — it must not run out of the panel */
  left: auto;
  min-width: 172px;
  padding: 8px;
}
.rt-swatches {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 6px;
  margin-bottom: 8px;
}
.rt-swatch {
  width: 22px;
  height: 22px;
  border-radius: var(--r-sm);
  border: 1px solid rgba(0, 0, 0, 0.12);
  cursor: pointer;
  padding: 0;
  transition: transform var(--t-fast);
}
.rt-swatch:hover { transform: scale(1.12); }
.rt-custom {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: var(--fs-xs);
  color: var(--fg-secondary);
  cursor: pointer;
}
.rt-note-anchor { position: relative; display: inline-flex; }
.rt-math-anchor { position: relative; display: inline-flex; }
.rt-md-anchor { position: relative; display: inline-flex; }
/* the floating editors (teleported to the body) */
.rt-math-pop, .rt-md-pop {
  position: fixed;
  z-index: 320;
  padding: 10px;
}
.rt-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.rt-seg { display: inline-flex; background: var(--bg-hover); border-radius: var(--r-sm); padding: 2px; }
.rt-seg-btn {
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--fg-secondary);
  font-size: var(--fs-xs);
  font-family: inherit;
  padding: 2px 8px;
  cursor: pointer;
}
.rt-seg-btn.on { background: var(--accent); color: var(--fg-on-accent); }
.rt-math-label {
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--fg-tertiary);
  text-transform: uppercase;
  letter-spacing: 0.4px;
  margin-bottom: 6px;
}
.rt-pop-head .rt-math-label { margin-bottom: 0; }
.rt-math-input {
  width: 100%;
  padding: 6px 9px;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  background: var(--bg-field, var(--bg-input));
  color: var(--fg-text);
  font-size: var(--fs-sm);
  font-family: var(--font-mono);
  outline: none;
}
.rt-math-input:focus { border-color: var(--accent); }
.rt-math-hint {
  margin-top: 6px;
  font-size: var(--fs-xs);
  color: var(--fg-tertiary);
}
.rt-math-preview {
  margin-top: 8px;
  padding: 8px;
  border-radius: var(--r-sm);
  background: var(--bg-hover);
  color: var(--fg-text);
  font-size: var(--fs-sm);
  min-height: 30px;
  overflow-x: auto;
}
.rt-math-error { margin-top: 6px; font-size: var(--fs-xs); color: var(--danger); }
.rt-math-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 8px; }
.rt-math-btn {
  border: none;
  border-radius: var(--r-sm);
  background: var(--bg-hover);
  color: var(--fg-secondary);
  font-size: var(--fs-xs);
  font-family: inherit;
  padding: 5px 10px;
  cursor: pointer;
}
.rt-math-btn:hover { background: var(--bg-active); color: var(--fg-text); }
.rt-math-btn.primary { background: var(--accent); color: var(--fg-on-accent); }
.rt-math-btn.primary:disabled { opacity: 0.5; cursor: default; }
.rt-math-btn.danger { color: var(--danger); }
.rt-math-btn.danger:hover { background: color-mix(in srgb, var(--danger) 12%, transparent); }
.rt-math-spacer { flex: 1; }

/* the menu of a formula (right click) */
.ctx-backdrop { position: fixed; inset: 0; z-index: 320; }
.ctx { position: fixed; min-width: 168px; padding: 4px; }
.ctx .pop-item {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 7px 9px; border: none; border-radius: var(--r-sm);
  background: transparent; color: var(--fg-text);
  font-size: var(--fs-sm); font-family: inherit; text-align: left;
  cursor: pointer;
}
.ctx .pop-item:hover { background: var(--bg-hover); }
.ctx .pop-item.danger { color: var(--danger); }
.rt-mark-note { font-size: 12px; line-height: 1; }
.rt-md-icon { flex: none; }
.rt-note-swatches { grid-template-columns: repeat(6, 1fr); }
.rt-note-swatch { width: 20px; height: 20px; }
.rt-note-swatch.on { outline: 2px solid var(--accent); outline-offset: 1px; }
.rt-custom input[type="color"] {
  width: 24px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
}
/* the cheat sheet: the syntax on the left, what it does on the right */
.rt-md-grid {
  display: grid;
  grid-template-columns: auto 1fr;
  column-gap: 12px;
  row-gap: 5px;
  align-items: baseline;
}
.rt-md-code {
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  color: var(--fg-text);
  white-space: nowrap;
}
.rt-md-what { font-size: var(--fs-xs); color: var(--fg-secondary); }
.rt-md-hint {
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid var(--divider);
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--fg-tertiary);
}
</style>
