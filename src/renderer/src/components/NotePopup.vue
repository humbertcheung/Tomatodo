<script setup>
/**
 * macOS Stickies-style note popup — opens on double-click.
 * Resizable (corner handle), draggable (header), rich editable content
 * with image paste; delete included. Original implementation.
 */
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { state, updateNote, deleteNote, askConfirm, toast, noteDisplayName, NOTE_COLORS, NOTE_COLOR_HEX } from '../store'
import { t } from '../i18n'
import { copyStyle, pasteStyle } from '../lib/formatpainter'
import { handleEditorShortcuts, copySelection, resetFormat } from '../lib/editor-tools'
import { renderMathIn } from '../lib/math'
import { MATH_CLASS } from '../lib/math'
import { handleMarkdownKeydown, handleMarkdownInput, handleMarkdownCompositionEnd, commitInline, syncTaskBox, cleanMarkdownHtml, mergeCodeBlocks } from '../lib/markdown-rules'
import { tryMarkdownPaste } from '../lib/markdown-paste'
import { speech, cancelDictation, stopSpeech } from '../lib/speech'
import { useImageTools } from '../lib/image-tools'
import { useNoteMenu } from '../lib/note-menu'
import RichToolbar from './RichToolbar.vue'
import NoteMenu from './NoteMenu.vue'
import ImageLightbox from './ImageLightbox.vue'
import { X, Trash2, Copy } from 'lucide-vue-next'

const note = computed(() => state.notes.find((n) => n.id === state.notePopupId))
const title = ref('')
const editor = ref(null)
let saveTimer = null
let dragState = null
const toolbarRef = ref(null)

const pos = ref({ x: 140, y: 90 })
const size = ref({ w: 320, h: 260 })

// image selection, resizing and the big preview.
// The refs are destructured on purpose: a ref nested inside a plain object
// is NOT unwrapped in the template — only top-level bindings are.
const {
  handle: imgHandle,
  preview: imgPreview,
  onEditorMouseDown: onImgMouseDown,
  onEditorDblClick: onImgDblClick,
  onResizeDown: onImgResizeDown,
  onScroll: onImgScroll,
  closePreview
} = useImageTools(editor)

// the right-click menu of the editor: copy the image / copy the text /
// clear the note (with a confirmation)
const {
  menu: noteMenu,
  close: closeNoteMenu,
  onContextMenu: onEditorContextMenu,
  pick: onNoteMenuPick
} = useNoteMenu(editor, {
  onClear: async () => {
    const ok = await askConfirm({
      title: t('note.menuClearTitle'),
      message: t('note.menuClearMessage'),
      ok: t('note.menuClearConfirm'),
      danger: true
    })
    if (!ok) return
editor.value.innerHTML = ''
    scheduleSave()
  }
})
let resizeState = null

// per-note window geometry is persisted so size/position survive reopening
async function loadGeometry(id) {
  try {
    const saved = await window.api.settings.get('noteWindows')
    const g = saved && saved[id]
    if (g) {
      pos.value = { x: g.x, y: g.y }
      size.value = { w: g.w, h: g.h }
    }
  } catch { /* defaults */ }
}
async function saveGeometry(id) {
  try {
    const saved = (await window.api.settings.get('noteWindows')) || {}
    saved[id] = { x: Math.round(pos.value.x), y: Math.round(pos.value.y), w: Math.round(size.value.w), h: Math.round(size.value.h) }
    await window.api.settings.set('noteWindows', saved)
  } catch { /* ignore */ }
}

/** keep the sticky inside the app window; grow the app window when needed */
async function ensureInsideApp() {
  const vw = window.innerWidth, vh = window.innerHeight
  const margin = 12
  let changed = false
  if (pos.value.x + size.value.w > vw - margin) {
    pos.value.x = Math.max(margin, vw - margin - size.value.w)
    changed = true
  }
  if (pos.value.y + size.value.h > vh - margin) {
    pos.value.y = Math.max(margin, vh - margin - size.value.h)
    changed = true
  }
  if (changed) {
    // ask the main process to enlarge the app window so the sticky can fit
    try {
      await window.api.window.ensureBounds({ x: pos.value.x, y: pos.value.y, w: size.value.w, h: size.value.h })
    } catch { /* ignore */ }
  }
}

/** custom resize handle (bottom-right): persists the new size */
function onResizeDown(e) {
  e.preventDefault()
  e.stopPropagation()
  resizeState = { sx: e.clientX, sy: e.clientY, w: size.value.w, h: size.value.h }
  window.addEventListener('mousemove', onResizeMove)
  window.addEventListener('mouseup', onResizeUp)
}
function onResizeMove(e) {
  if (!resizeState) return
  const w = Math.max(240, resizeState.w + (e.clientX - resizeState.sx))
  const h = Math.max(180, resizeState.h + (e.clientY - resizeState.sy))
  size.value = { w, h }
  ensureInsideApp()
}
async function onResizeUp() {
  resizeState = null
  window.removeEventListener('mousemove', onResizeMove)
  window.removeEventListener('mouseup', onResizeUp)
  if (note.value) await saveGeometry(note.value.id)
}

function loadContent() {
  if (!note.value) return
  const c = note.value.content || ''
  nextTick(() => {
    if (!editor.value) return
    // a code block is one card — the lines of an older note are joined
    if (/<[a-z][\s\S]*>/i.test(c)) editor.value.innerHTML = mergeCodeBlocks(c)
    else editor.value.textContent = c
    // the formulas are rendered with KaTeX
    renderMathIn(editor.value)
  })
}

/* The window's top bar is an `-webkit-app-region: drag` area, and a drag
   region swallows every pointer event that lands on it — whatever is
   painted on top. So a sticky that is parked against the top edge would
   lose its drag handle and its close button: the whole app window would
   move instead. While the sticky overlaps that band the window's chrome
   is therefore taken out of the drag region. */
const CHROME_BAND = 52          // the top bar (and the traffic lights) height
function syncChromeGuard() {
  const overlaps = !!state.notePopupId && pos.value.y < CHROME_BAND
  document.documentElement.classList.toggle('sticky-on-chrome', overlaps)
}
watch([() => state.notePopupId, () => pos.value.y], syncChromeGuard, { immediate: true })

watch(() => state.notePopupId, (id) => {
  if (id) {
    title.value = note.value?.title || ''
    loadGeometry(id)
    loadContent()
    nextTick(() => editor.value?.focus())
  }
}, { immediate: true })

watch(() => note.value?.content, (c) => {
  // external updates (the right panel or another window) sync into the popup
  if (!note.value || !editor.value) return
  const html = c || ''
  // our own save already put the very same markup in place — rewriting it
  // would only reset the selection and the scroll position
  if (editor.value.innerHTML === html) return
  // … and not while the caret is in use (in the editor, or in the formula
  // popover that is about to insert at the caret)
  if (document.activeElement === editor.value) return
  if (toolbarRef.value?.popoverOpen?.()) return
  editor.value.innerHTML = html
})

/** markdown turns into formatting as it is typed (the setting can turn it off) */
const markdownOn = () => state.settings.markdownInput !== false
function onEditorInput(e) {
  handleMarkdownInput(e, editor.value, { enabled: markdownOn(), openMath: (o) => toolbarRef.value?.newMath(o) })
  scheduleSave()
}
/** text an input method commits can end a formula / underscore pair in front of it (`$x$，`) */
function onEditorCompositionEnd(e) {
  if (handleMarkdownCompositionEnd(e, editor.value, { enabled: markdownOn() })) scheduleSave()
}
/** a formula / an underscore pair waiting behind the caret is finished when the editor is left */
function onEditorBlur() { commitInline(editor.value) }
/** a task checkbox's state must reach the saved markup; ⌘-click opens a link */
function onEditorClick(e) {
  if (syncTaskBox(e.target, editor.value)) { scheduleSave(); return }
  const link = e.target?.closest?.('a[href]')
  if (link && (e.metaKey || e.ctrlKey)) {
    e.preventDefault()
    window.api.openExternal(link.getAttribute('href'))
  }
}
function onEditorChange(e) {
  if (syncTaskBox(e.target, editor.value)) scheduleSave()
}

/** write the editor's current content to the store right away */
function flushSave() {
  clearTimeout(saveTimer)
  saveTimer = null
  if (!note.value) return
  // the editor's zero-width caret helpers are not part of the note
  const html = editor.value ? cleanMarkdownHtml(editor.value.innerHTML) : ''
  const t = title.value.trim()
  if (t !== note.value.title || html !== note.value.content) {
    updateNote(note.value.id, { title: t, content: html })
  }
}

function scheduleSave() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(flushSave, 500)
}

/** Chromium's own plain-text flavour adds a line per block boundary — write
 *  the note's real line structure instead */
function onEditorCopy(e) { copySelection(e, editor.value) }

/** reset the formatting — with a confirmation */
async function onReset() {
  if (!note.value) return
  const ok = await askConfirm({ title: t('edit.resetStyle'), message: t('edit.resetStyleConfirm') })
  if (!ok) return
  resetFormat(editor.value)
}

/** the note's background colour */
function onNoteColor(c) {
  if (!note.value || !c) return
  updateNote(note.value.id, { color: c })
}

/** a double click: a formula opens the formula editor, an image opens
 *  the big preview */
function onEditorDblClick(e) {
  const math = e.target?.closest?.(`.${MATH_CLASS}`)
  if (math && editor.value?.contains(math)) {
    toolbarRef.value?.editMath(math)
    return
  }
  onImgDblClick(e)
}

async function onPaste(e) {
  const cd = e.clipboardData
  if (!cd) return
  // plain text that carries markdown is rendered
  if (tryMarkdownPaste(e, editor.value, { enabled: state.settings.markdownPaste !== false })) { scheduleSave(); return }
  const { pasteRichContent } = await import('../lib/richtext')
  const handled = await pasteRichContent(editor.value, cd)
  if (handled) { e.preventDefault(); scheduleSave() }
}

function fmtCmd(cmd) {
  editor.value?.focus()
  document.execCommand(cmd, false, null)
  scheduleSave()
}

/** ⌥⌘C / ⌥⌘V format painter (shared with the other two editors) */
function onEditorKeydown(e) {
  // `# ` / `- ` / ``` … at the start of a line, and Enter leaving a code block
  if (handleMarkdownKeydown(e, editor.value, {
    enabled: markdownOn(),
    openMath: (o) => toolbarRef.value?.newMath(o)
  })) return
  // ⌘/Ctrl + B/I/U/T (bold, italic, underline, strike-through) and
  // ⌘/Ctrl + +/- (the font size) come next — they carry no Alt key
  if (handleEditorShortcuts(e, editor.value)) return
  if (!(e.metaKey && e.altKey)) return
  // e.code, not e.key — Option is a dead key on macOS (⌥⌘C arrives as "ç")
  if (e.code === 'KeyC') {
    e.preventDefault()
    if (copyStyle(editor.value)) toast(t('edit.styleCopied'))
  } else if (e.code === 'KeyV') {
    e.preventDefault()
    const r = pasteStyle(editor.value)
    if (r === 'ok') toast(t('edit.stylePasted'))
    else toast(t('edit.styleEmpty'))
  }
}

async function onCopy() {
  if (!note.value) return
  const ok = await window.api.notes.copy(note.value.id)
  if (ok) toast(t('note.copied'))
}

async function onDelete() {
  if (!note.value) return
  const ok = await askConfirm({ title: t('note.delete'), message: `“${noteDisplayName(note.value)}”` })
  if (ok) {
    await deleteNote(note.value)
    close()
  }
}
function close() {
  // flush right away — the debounced save would find no note anymore,
  // because the popup id is cleared below
  if (editor.value) commitInline(editor.value)
  flushSave()
  state.notePopupId = null
}

// ---- drag by header ----
function onBarDown(e) {
  if (e.target.closest('button')) return
  dragState = { sx: e.clientX - pos.value.x, sy: e.clientY - pos.value.y }
  window.addEventListener('mousemove', onDragMove)
  window.addEventListener('mouseup', onDragUp)
}
function onDragMove(e) {
  if (!dragState) return
  pos.value = {
    x: Math.max(0, Math.min(window.innerWidth - 160, e.clientX - dragState.sx)),
    y: Math.max(0, Math.min(window.innerHeight - 80, e.clientY - dragState.sy))
  }
}
async function onDragUp() {
  dragState = null
  window.removeEventListener('mousemove', onDragMove)
  window.removeEventListener('mouseup', onDragUp)
  if (note.value) await saveGeometry(note.value.id)
}

function fmtDate(iso) {
  if (!iso) return ''
  const lang = state.lang === 'zh' ? 'zh-CN' : 'en-US'
  return new Date(iso).toLocaleString(lang, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

onMounted(() => { if (note.value) loadContent() })
onBeforeUnmount(() => {
  clearTimeout(saveTimer)
  document.documentElement.classList.remove('sticky-on-chrome')
  // a dictation / a reading of this editor ends with the sticky
  cancelDictation(editor.value)
  if (speech.reader === editor.value) stopSpeech()
})
</script>

<template>
  <Teleport to="body">
    <div v-if="note" class="sticky-pop" :data-color="note.color"
      :style="{ left: pos.x + 'px', top: pos.y + 'px', width: size.w + 'px', height: size.h + 'px' }">
      <div class="sp-bar" @mousedown="onBarDown">
        <span class="sp-title">{{ t('note.title') }}</span>
        <button class="sp-close" :aria-label="t('misc.cancel')" @click="close"><X :size="14" /></button>
      </div>

      <div class="sp-body">
        <input v-model="title" class="sp-name" :placeholder="t('note.placeholder')" :spellcheck="false" @input="scheduleSave" />
        <RichToolbar
          ref="toolbarRef"
          :editor="editor"
          :note-colors="NOTE_COLORS"
          :note-color="note?.color"
          :speech-title="title"
          @note-color="onNoteColor"
          @reset="onReset"
        />
        <div class="sp-edit-wrap">
          <div
            ref="editor"
            class="sp-content"
            contenteditable="true"
            data-placeholder="记录内容…"
            @input="onEditorInput"
            @compositionend="onEditorCompositionEnd"
            @paste="onPaste"
            @copy="onEditorCopy"
            @keydown="onEditorKeydown"
            @blur="onEditorBlur"
            @click="onEditorClick"
            @change.capture="onEditorChange"
            @mousedown="onImgMouseDown"
          @contextmenu="onEditorContextMenu"
            @dblclick="onEditorDblClick"
            @scroll="onImgScroll"
          ></div>
          <!-- the resize grip lives outside the editor, so it never lands in the note -->
          <div
            v-if="imgHandle.visible"
            class="img-grip"
            :style="{ left: imgHandle.left + 'px', top: imgHandle.top + 'px' }"
            @mousedown="onImgResizeDown"
          ></div>
        </div>
        <div class="sp-foot">
          <span class="sp-meta">{{ t('note.updated') }} · {{ fmtDate(note.updated_at) }}</span>
          <button class="sp-copy" :aria-label="t('note.copyAll')" :title="t('note.copyAll')" @click="onCopy">
            <Copy :size="14" :stroke-width="2" />
          </button>
          <button class="sp-del" :aria-label="t('note.delete')" @click="onDelete"><Trash2 :size="14" /> {{ t('note.delete') }}</button>
        </div>
      </div>

      <!-- resize handle (bottom-right corner) -->
      <div class="sp-resize" @mousedown="onResizeDown"></div>

      <ImageLightbox :src="imgPreview.src" :open="imgPreview.open" @close="closePreview" />
    <NoteMenu
      :open="noteMenu.open" :x="noteMenu.x" :y="noteMenu.y" :items="noteMenu.items"
      @close="closeNoteMenu" @pick="onNoteMenuPick"
    />
    </div>
  </Teleport>
</template>

<style scoped>
.sticky-pop {
  position: fixed;
  z-index: 300;
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  overflow: hidden;
  min-width: 240px;
  min-height: 200px;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35), 0 4px 12px rgba(0, 0, 0, 0.22);
  background: linear-gradient(170deg, #fdf6c3 0%, #fbf2a8 100%);
  color: #4a4322;
  /* The app window's top bar is an `-webkit-app-region: drag` area, and a
     drag region swallows every pointer event that lands on it — no matter
     what is painted on top. Whenever the sticky was dragged up against the
     top edge it overlapped that region, so its own drag handle and its
     close button stopped working and the whole app window moved instead.
     Excluding the sticky (and everything inside it) from the drag region
     keeps its controls alive wherever it is parked. */
  -webkit-app-region: no-drag;
}
.sticky-pop :deep(*) { -webkit-app-region: no-drag; }
.sticky-pop[data-color="green"] { background: linear-gradient(170deg, #e2f6d9 0%, #d2efc2 100%); color: #2f4a22; }
.sticky-pop[data-color="blue"] { background: linear-gradient(170deg, #ddeafd 0%, #c9defb 100%); color: #223a5c; }
.sticky-pop[data-color="pink"] { background: linear-gradient(170deg, #fce3ef 0%, #fbd0e4 100%); color: #5c2340; }
.sticky-pop[data-color="purple"] { background: linear-gradient(170deg, #ece2fb 0%, #e0d0fa 100%); color: #3f2a5c; }
.sticky-pop[data-color="orange"] { background: linear-gradient(170deg, #fdeacd 0%, #fcdcb0 100%); color: #5c3f1d; }

.sp-bar {
  display: flex;
  align-items: center;
  padding: 6px 8px 4px;
  cursor: move;
  user-select: none;
  flex-shrink: 0;
}
.sp-title { font-size: 10px; font-weight: 600; opacity: 0.55; letter-spacing: 0.4px; }
.sp-close {
  margin-left: auto;
  width: 20px; height: 20px;
  border: none; border-radius: var(--r-full);
  background: rgba(0, 0, 0, 0.10);
  color: inherit;
  cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
}
.sp-close:hover { background: rgba(0, 0, 0, 0.18); }

.sp-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: 2px 12px 18px;
  min-height: 0;
}
.sp-name {
  border: none; outline: none; background: transparent;
  font-size: 14px; font-weight: 650; color: inherit;
  font-family: inherit;
  padding: 2px 0 6px;
  border-bottom: 1px dashed rgba(0, 0, 0, 0.14);
}
.sp-content {
  flex: 1;
  position: relative;
  overflow-y: auto;
  outline: none;
  font-size: 13px;
  line-height: 1.55;
  min-height: 60px;
}
.sp-content:empty::before {
  content: attr(data-placeholder);
  color: rgba(0, 0, 0, 0.35);
}
.sp-content :deep(img) { max-width: 100%; border-radius: 6px; margin: 2px 0; }
/* the selected image gets a frame — the grip resizes it */
.sp-content :deep(img.img-selected) { outline: 2px solid var(--accent); outline-offset: 2px; }
/* the editor + its resize grip share a positioning context */
.sp-edit-wrap { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; }
.img-grip {
  position: absolute;
  width: 10px;
  height: 10px;
  margin: -5px 0 0 -5px;
  border-radius: 3px;
  background: var(--accent);
  border: 1.5px solid #fff;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.3);
  cursor: nwse-resize;
  z-index: 3;
}
.sp-content :deep(ul), .sp-content :deep(ol) { padding-left: 1.3em; }

.sp-foot {
  display: flex; align-items: center;
  gap: 10px;
  padding-top: 8px;
  flex-shrink: 0;
}
.sp-meta {
  font-size: 10px;
  opacity: 0.55;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-right: auto;
  min-width: 0;
}
.sp-copy {
  margin-left: auto;
  width: 26px; height: 22px;
  border: none; border-radius: var(--r-sm);
  background: rgba(0, 0, 0, 0.08);
  color: inherit;
  cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0;
}
.sp-copy:hover { background: rgba(0, 0, 0, 0.16); }
.sp-resize {
  position: absolute;
  right: 0; bottom: 0;
  width: 18px; height: 18px;
  cursor: nwse-resize;
  z-index: 5;
}
/* the grip itself is drawn small and fine — the element stays 18×18 so it
   remains an easy grab target */
.sp-resize::before {
  content: '';
  position: absolute;
  right: 1px; bottom: 1px;
  width: 13px; height: 13px;
  background:
    linear-gradient(135deg, transparent 0 54%, rgba(0,0,0,0.20) 54% 60%, transparent 60% 73%, rgba(0,0,0,0.20) 73% 79%, transparent 79%);
  border-bottom-right-radius: 9px;
}
.sp-del {
  display: inline-flex; align-items: center; gap: 4px;
  border: none; border-radius: var(--r-sm);
  background: rgba(0, 0, 0, 0.08);
  color: inherit;
  font-size: 10px;
  padding: 3px 8px;
  cursor: pointer;
  font-family: inherit;
  flex-shrink: 0;
}
.sp-del:hover { background: var(--danger); color: #fff; }
</style>
