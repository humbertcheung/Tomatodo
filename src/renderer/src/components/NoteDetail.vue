<script setup>
import { computed, ref, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { state, updateNote, deleteNote, askConfirm, NOTE_COLORS, toast, noteDisplayName } from '../store'
import { t } from '../i18n'
import { copyStyle, pasteStyle } from '../lib/formatpainter'
import { handleEditorShortcuts, copySelection, resetFormat } from '../lib/editor-tools'
import { renderMathIn } from '../lib/math'
import { MATH_CLASS } from '../lib/math'
import { handleMarkdownKeydown, handleMarkdownInput, handleMarkdownCompositionEnd, commitInline, syncTaskBox, cleanMarkdownHtml, mergeCodeBlocks } from '../lib/markdown-rules'
import { tryMarkdownPaste } from '../lib/markdown-paste'
import { useImageTools } from '../lib/image-tools'
import { useNoteMenu } from '../lib/note-menu'
import RichToolbar from './RichToolbar.vue'
import NoteMenu from './NoteMenu.vue'
import ImageLightbox from './ImageLightbox.vue'
import { X, Pin, PinOff, Trash2 } from 'lucide-vue-next'

const props = defineProps({ noteId: { type: String, required: true } })
const emit = defineEmits(['close'])

const note = computed(() => state.notes.find((n) => n.id === props.noteId))
const title = ref('')
const titleEl = ref(null)
const contentEl = ref(null)
const colorOpen = ref(false)
let saveTimer = null
const toolbarRef = ref(null)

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
} = useImageTools(contentEl)

// the right-click menu of the editor: copy the image / copy the text /
// clear the note (with a confirmation)
const {
  menu: noteMenu,
  close: closeNoteMenu,
  onContextMenu: onEditorContextMenu,
  pick: onNoteMenuPick
} = useNoteMenu(contentEl, {
  onClear: async () => {
    const ok = await askConfirm({
      title: t('note.menuClearTitle'),
      message: t('note.menuClearMessage'),
      ok: t('note.menuClearConfirm'),
      danger: true
    })
    if (!ok) return
contentEl.value.innerHTML = ''
    scheduleSave()
  }
})

function setContent(html) {
  nextTick(() => {
    if (!contentEl.value) return
    const c = html || ''
    // a code block is one card — the lines of an older note are joined
    if (/<[a-z][\s\S]*>/i.test(c)) contentEl.value.innerHTML = mergeCodeBlocks(c)
    else contentEl.value.textContent = c
    // the formulas are rendered with KaTeX
    renderMathIn(contentEl.value)
  })
}
/** markdown turns into formatting as it is typed (the setting can turn it off) */
const markdownOn = () => state.settings.markdownInput !== false
function onContentInput(e) {
  handleMarkdownInput(e, contentEl.value, { enabled: markdownOn(), openMath: (o) => toolbarRef.value?.newMath(o) })
  scheduleSave()
}
/** text an input method commits can end a formula / underscore pair in front of it (`$x$，`) */
function onContentCompositionEnd(e) {
  if (handleMarkdownCompositionEnd(e, contentEl.value, { enabled: markdownOn() })) scheduleSave()
}
/** a formula / an underscore pair waiting behind the caret is finished when the editor is left */
function onContentBlur() { commitInline(contentEl.value) }
/** a task checkbox's state must reach the saved markup; ⌘-click opens a link */
function onContentClick(e) {
  if (syncTaskBox(e.target, contentEl.value)) { scheduleSave(); return }
  const link = e.target?.closest?.('a[href]')
  if (link && (e.metaKey || e.ctrlKey)) {
    e.preventDefault()
    window.api.openExternal(link.getAttribute('href'))
  }
}
function onContentChange(e) {
  if (syncTaskBox(e.target, contentEl.value)) scheduleSave()
}
/** a double click: a formula opens the formula editor, an image opens
 *  the big preview */
function onContentDblClick(e) {
  const math = e.target?.closest?.(`.${MATH_CLASS}`)
  if (math && contentEl.value?.contains(math)) {
    toolbarRef.value?.editMath(math)
    return
  }
  onImgDblClick(e)
}
/** Chromium's own plain-text flavour adds a line per block boundary — write
 *  the note's real line structure instead */
function onContentCopy(e) { copySelection(e, contentEl.value) }
async function onPaste(e) {
  const cd = e.clipboardData
  if (!cd) return
  // plain text that carries markdown is rendered
  if (tryMarkdownPaste(e, contentEl.value, { enabled: state.settings.markdownPaste !== false })) { scheduleSave(); return }
  const { pasteRichContent } = await import('../lib/richtext')
  const handled = await pasteRichContent(contentEl.value, cd)
  if (handled) { e.preventDefault(); scheduleSave() }
}
function fmtCmd(cmd) {
  contentEl.value?.focus()
  document.execCommand(cmd, false, null)
  scheduleSave()
}

/** ⌥⌘C / ⌥⌘V format painter (shared with the other two editors) */
function onEditorKeydown(e) {
  // `# ` / `- ` / ``` … at the start of a line, and Enter leaving a code block
  if (handleMarkdownKeydown(e, contentEl.value, {
    enabled: markdownOn(),
    openMath: (o) => toolbarRef.value?.newMath(o)
  })) return
  // ⌘/Ctrl + B/I/U/T (bold, italic, underline, strike-through) and
  // ⌘/Ctrl + +/- (the font size) come next — they carry no Alt key
  if (handleEditorShortcuts(e, contentEl.value)) return
  if (!(e.metaKey && e.altKey)) return
  // e.code, not e.key — Option is a dead key on macOS (⌥⌘C arrives as "ç")
  if (e.code === 'KeyC') {
    e.preventDefault()
    if (copyStyle(contentEl.value)) toast(t('edit.styleCopied'))
  } else if (e.code === 'KeyV') {
    e.preventDefault()
    const r = pasteStyle(contentEl.value)
    if (r === 'ok') toast(t('edit.stylePasted'))
    else toast(t('edit.styleEmpty'))
  }
}

watch(() => props.noteId, () => {
  title.value = note.value?.title || ''
  setContent(note.value?.content || '')
  colorOpen.value = false
}, { immediate: true })

// The sticky popup edits the very same note. Its saves land in the store, so
// the panel has to mirror them — otherwise the panel kept showing the text
// the note had before the popup was opened.
watch(() => note.value?.content, (c) => {
  if (!contentEl.value) return
  const html = c || ''
  // our own save already produced this exact markup — rewriting it would
  // only reset the caret and the scroll position
  if (contentEl.value.innerHTML === html) return
  // … and nothing is rewritten while the caret is in use: in the editor, or
  // in the formula popover that is about to insert at the caret
  if (document.activeElement === contentEl.value) return
  if (toolbarRef.value?.popoverOpen?.()) return
  setContent(html)
})

watch(() => note.value?.title, (v) => {
  const next = v || ''
  if (title.value === next) return
  if (document.activeElement === titleEl.value) return
  title.value = next
})

function scheduleSave() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    if (!note.value || !contentEl.value) return
    // the editor's zero-width caret helpers are not part of the note
    const html = cleanMarkdownHtml(contentEl.value.innerHTML)
    const t = title.value.trim()
    if (t !== note.value.title || html !== note.value.content) {
      updateNote(note.value.id, { title: t, content: html })
    }
  }, 500)
}

/** reset the formatting — with a confirmation */
async function onReset() {
  if (!note.value) return
  const ok = await askConfirm({ title: t('edit.resetStyle'), message: t('edit.resetStyleConfirm') })
  if (!ok) return
  resetFormat(contentEl.value)
}

async function onPin() {
  if (!note.value) return
  await updateNote(note.value.id, { pinned: note.value.pinned ? 0 : 1 })
}
async function setColor(c) {
  if (!note.value) return
  await updateNote(note.value.id, { color: c })
  colorOpen.value = false
}
async function onDelete() {
  if (!note.value) return
  const ok = await askConfirm({ title: t('note.delete'), message: `“${noteDisplayName(note.value)}”` })
  if (ok) await deleteNote(note.value)
}

function fmtDate(iso) {
  if (!iso) return ''
  const lang = state.lang === 'zh' ? 'zh-CN' : 'en-US'
  return new Date(iso).toLocaleString(lang, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
</script>

<template>
  <div v-if="note" class="ndetail" :data-color="note.color">
    <div class="nd-top">
      <button class="chip-btn" :class="{ on: !!note.pinned }" @click="onPin">
        <component :is="note.pinned ? PinOff : Pin" :size="14" />
        <span>{{ note.pinned ? t('note.unpin') : t('note.pin') }}</span>
      </button>
      <div class="pop-anchor">
        <button class="color-dot" :data-color="note.color" :aria-label="t('note.colors')" @click="colorOpen = !colorOpen">
          <span class="cd-inner"></span>
        </button>
        <div v-if="colorOpen" class="popover color-pop">
          <div class="pop-label">{{ t('note.colors') }}</div>
          <div class="color-row">
            <button
              v-for="c in NOTE_COLORS" :key="c"
              class="color-dot big" :data-color="c"
              :aria-label="c"
              @click="setColor(c)"
            ><span class="cd-inner"></span></button>
          </div>
        </div>
      </div>
      <button class="icon-btn close-btn" :aria-label="t('misc.cancel')" @click="emit('close')"><X :size="16" /></button>
    </div>

    <div class="nd-scroll">
      <RichToolbar ref="toolbarRef" :editor="contentEl" :speech-title="title" @reset="onReset" />
      <input
        v-model="title"
        class="nd-title"
        :placeholder="t('note.placeholder')"
        :spellcheck="false"
        @input="scheduleSave"
        @keydown.enter="$event.target.blur()"
      />
      <div class="ed-wrap">
        <div
          ref="contentEl"
          class="nd-content"
          contenteditable="true"
          :data-placeholder="t('note.contentPlaceholder')"
          @input="onContentInput"
          @compositionend="onContentCompositionEnd"
          @paste="onPaste"
          @copy="onContentCopy"
          @keydown="onEditorKeydown"
          @blur="onContentBlur"
          @click="onContentClick"
          @change.capture="onContentChange"
          @mousedown="onImgMouseDown"
          @contextmenu="onEditorContextMenu"
          @dblclick="onContentDblClick"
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
      <div class="nd-meta">{{ t('note.updated') }} · {{ fmtDate(note.updated_at) }}</div>
    </div>

    <div class="nd-foot">
      <button class="delete-btn" @click="onDelete"><Trash2 :size="15" /> {{ t('note.delete') }}</button>
    </div>

    <ImageLightbox :src="imgPreview.src" :open="imgPreview.open" @close="closePreview" />
    <NoteMenu
      :open="noteMenu.open" :x="noteMenu.x" :y="noteMenu.y" :items="noteMenu.items"
      @close="closeNoteMenu" @pick="onNoteMenuPick"
    />
  </div>
</template>

<style scoped>
.ndetail { display: flex; flex-direction: column; height: 100%; min-width: 0; }
.nd-top {
  display: flex; align-items: center; gap: 8px;
  padding: 12px 14px 4px;
  flex-shrink: 0;
}
.chip-btn {
  display: inline-flex; align-items: center; gap: 6px;
  border: 1px solid var(--divider);
  border-radius: var(--r-full);
  background: var(--bg-card);
  color: var(--fg-secondary);
  font-size: var(--fs-xs);
  font-weight: 500;
  padding: 5px 11px;
  cursor: pointer;
  transition: all var(--t-fast);
  font-family: inherit;
}
.chip-btn:hover { border-color: var(--border-strong); color: var(--fg-text); }
.chip-btn.on { color: var(--theme-orange); border-color: var(--theme-orange); background: var(--theme-orange-soft); }
.close-btn { margin-left: auto; }

.pop-anchor { position: relative; }
.color-pop { left: 0; top: 32px; }
.color-row { display: flex; gap: 8px; padding: 4px 8px 8px; }

.color-dot {
  width: 24px; height: 24px;
  border-radius: var(--r-full);
  border: 2px solid transparent;
  padding: 0;
  cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  transition: transform var(--t-fast);
  background: transparent;
}
.color-dot:hover { transform: scale(1.12); }
.color-dot.big { width: 26px; height: 26px; }
.cd-inner { width: 16px; height: 16px; border-radius: var(--r-full); display: block; }
.color-dot.big .cd-inner { width: 18px; height: 18px; }

.color-dot[data-color="yellow"] .cd-inner { background: #e8b93c; }
.color-dot[data-color="green"] .cd-inner { background: #3cb371; }
.color-dot[data-color="blue"] .cd-inner { background: #4a7bf7; }
.color-dot[data-color="pink"] .cd-inner { background: #e464a8; }
.color-dot[data-color="purple"] .cd-inner { background: #a06ee2; }
.color-dot[data-color="orange"] .cd-inner { background: #e6913a; }

.nd-scroll { flex: 1; overflow-y: auto; padding: 10px 18px; min-height: 0; display: flex; flex-direction: column; }
.nd-title {
  border: none; outline: none;
  background: transparent;
  font-size: 19px; font-weight: 650;
  color: var(--fg-text);
  font-family: inherit;
  padding: 4px 2px 8px;
  border-bottom: 2px solid var(--divider);
  transition: border var(--t-fast);
  min-width: 0;
}
.nd-title:focus { border-color: var(--accent); }
.nd-content {
  flex: 1;
  position: relative;
  margin-top: 10px;
  border: none; outline: none;
  background: transparent;
  font-size: var(--fs-base);
  line-height: 1.7;
  color: var(--fg-text);
  font-family: inherit;
  min-height: 200px;
  overflow-y: auto;
  word-break: break-word;
}
.nd-content:empty::before { content: attr(data-placeholder); color: var(--fg-tertiary); }
.nd-content :deep(img) { max-width: 100%; border-radius: 8px; margin: 4px 0; }
/* the selected image gets a frame — the grip resizes it */
.nd-content :deep(img.img-selected) { outline: 2px solid var(--accent); outline-offset: 2px; }
/* the editor + its resize grip share a positioning context */
.ed-wrap { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; }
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
.nd-content :deep(ul), .nd-content :deep(ol) { padding-left: 1.3em; }
.nd-title::placeholder, .nd-content::placeholder { color: var(--fg-tertiary); }
.nd-meta { margin-top: 10px; font-size: var(--fs-xs); color: var(--fg-tertiary); }

.nd-foot { border-top: 1px solid var(--divider); padding: 10px 14px; flex-shrink: 0; }
.delete-btn {
  display: inline-flex; align-items: center; gap: 7px;
  border: 1px solid var(--theme-red-soft);
  border-radius: var(--r-md);
  background: var(--theme-red-soft);
  color: var(--danger);
  font-size: var(--fs-sm);
  font-weight: 500;
  padding: 7px 14px;
  cursor: pointer;
  transition: all var(--t-fast);
  font-family: inherit;
}
.delete-btn:hover { background: var(--danger); border-color: var(--danger); color: #fff; }
</style>
