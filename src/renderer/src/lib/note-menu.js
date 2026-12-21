/**
 * The right-click menu of the note editors.
 *
 * The browser's own menu is useless here (it offers "reload", "inspect" and
 * a text menu in English), so the editors get their own:
 *   - on an image   → copy the image (the picture lands on the clipboard as
 *                     an image, so it can be pasted into Mail or Word)
 *   - on a text selection → copy the text
 *   - on empty space → clear the note (with a confirmation — it cannot be
 *                     undone)
 *
 * A formula has its own menu (edit / copy source / delete) — that one wins.
 */
import { reactive } from 'vue'
import { t } from '../i18n'
import { MATH_CLASS } from './math'
import { rangeToPlainText } from './editor-tools'

export function useNoteMenu(editorRef, { onClear } = {}) {
  const menu = reactive({ open: false, x: 0, y: 0, items: [] })
  // what the right click hit — the menu is opened by a click, and by then
  // the selection (or the image) may be gone, so it is remembered here
  let hitImage = null
  let hitRange = null

  function close() {
    menu.open = false
    menu.items = []
  }

  /** what is under the cursor? */
  function classify(e, ed) {
    // a formula keeps its own menu
    const math = e.target?.closest?.(`.${MATH_CLASS}`)
    if (math && ed.contains(math)) return null
    const img = e.target?.closest?.('img')
    if (img && ed.contains(img)) return 'image'
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && sel.anchorNode && ed.contains(sel.anchorNode)) return 'text'
    return 'empty'
  }

  /** remember what the click hit */
  function remember(e, ed, kind) {
    hitImage = null
    hitRange = null
    if (kind === 'image') {
      const img = e.target?.closest?.('img')
      hitImage = img && ed.contains(img) ? img : null
    } else if (kind === 'text') {
      const sel = window.getSelection()
      if (sel && sel.rangeCount && !sel.getRangeAt(0).collapsed) {
        hitRange = sel.getRangeAt(0).cloneRange()
      }
    }
  }

  function onContextMenu(e) {
    const ed = editorRef.value
    if (!ed) return
    const kind = classify(e, ed)
    // a formula: the formula menu takes it (it stops the event itself)
    if (kind === null) return
    e.preventDefault()
    e.stopPropagation()
    remember(e, ed, kind)
    if (kind === 'image') {
      menu.items = [{ id: 'copy-image', label: t('note.menuCopyImage') }]
    } else if (kind === 'text') {
      menu.items = [{ id: 'copy', label: t('note.menuCopy') }]
    } else {
      menu.items = [{ id: 'clear', label: t('note.menuClear'), danger: true }]
    }
    menu.x = e.clientX
    menu.y = e.clientY
    menu.open = true
  }

  /** the picture that was right-clicked (its source is a data URL) */
  function imageSrc() {
    if (hitImage) return hitImage.getAttribute('src') || null
    const ed = editorRef.value
    if (!ed) return null
    const found = [...ed.querySelectorAll('img')].find((i) => i.classList.contains('img-selected'))
    return found?.getAttribute('src') || null
  }

  async function pick(id) {
    close()
    if (id === 'copy-image') {
      const src = imageSrc()
      if (!src) return
      await window.api.clipboard.writeImage(src)
      return
    }
    if (id === 'copy') {
      // the note's own line structure (the editor's copy handler uses the
      // same conversion) — written by the main process, so it does not
      // depend on the focus the menu took away
      const text = hitRange ? rangeToPlainText(hitRange) : ''
      if (!text) return
      await window.api.clipboard.writeText(text)
      return
    }
    if (id === 'clear') onClear?.()
  }

  return { menu, close, onContextMenu, pick }
}
