/**
 * Image tools for the note editors (the side panel and the sticky popup).
 *
 * Click an image → it is selected and a corner handle appears that resizes
 * it. Double click the image → the big preview opens (with a close button).
 *
 * The handle lives OUTSIDE the contenteditable — anything inserted into the
 * editor would end up in the saved note.
 */
import { ref, onBeforeUnmount } from 'vue'

const HANDLE = 10          // the grip's size in px
const MIN_WIDTH = 40

export function useImageTools(editorRef) {
  const selected = ref(null)
  const handle = ref({ visible: false, left: 0, top: 0 })
  const preview = ref({ open: false, src: '' })
  let drag = null

  function placeHandle() {
    const img = selected.value
    const ed = editorRef.value
    if (!img || !ed || !ed.contains(img)) {
      handle.value = { visible: false, left: 0, top: 0 }
      return
    }
    handle.value = {
      visible: true,
      left: ed.offsetLeft + img.offsetLeft + img.offsetWidth - HANDLE / 2 - ed.scrollLeft,
      top: ed.offsetTop + img.offsetTop + img.offsetHeight - HANDLE / 2 - ed.scrollTop
    }
  }

  function select(img) {
    const prev = selected.value
    if (prev && prev !== img) prev.classList.remove('img-selected')
    selected.value = img || null
    if (img) img.classList.add('img-selected')
    placeHandle()
  }

  /** a click inside the editor: pick an image or drop the selection */
  function onEditorMouseDown(e) {
    const img = e.target?.closest?.('img')
    if (img && editorRef.value?.contains(img)) {
      select(img)
      return
    }
    // a click on the text drops the image selection
    if (selected.value) select(null)
  }

  /** a double click opens the preview */
  function onEditorDblClick(e) {
    const img = e.target?.closest?.('img')
    if (!img || !editorRef.value?.contains(img)) return
    const src = img.getAttribute('src') || ''
    if (!src) return
    e.preventDefault()
    preview.value = { open: true, src }
  }

  function closePreview() {
    preview.value = { open: false, src: '' }
  }

  /* ---- the resize grip ---- */
  function onResizeDown(e) {
    const img = selected.value
    if (!img) return
    e.preventDefault()
    e.stopPropagation()
    drag = {
      x: e.clientX,
      width: img.getBoundingClientRect().width,
      ratio: (img.naturalWidth && img.clientWidth) ? img.naturalWidth / img.clientWidth : 0
    }
    window.addEventListener('mousemove', onResizeMove)
    window.addEventListener('mouseup', onResizeUp)
  }
  function onResizeMove(e) {
    const img = selected.value
    if (!img || !drag) return
    const w = Math.max(MIN_WIDTH, Math.round(drag.width + (e.clientX - drag.x)))
    img.style.width = w + 'px'
    // keep the height in step unless the image was scaled by the user
    if (drag.ratio) img.style.height = 'auto'
    placeHandle()
  }
  function onResizeUp() {
    window.removeEventListener('mousemove', onResizeMove)
    window.removeEventListener('mouseup', onResizeUp)
    const img = selected.value
    drag = null
    if (!img) return
    // the resize changed the markup — let the editor save it
    const ed = editorRef.value
    if (ed) ed.dispatchEvent(new Event('input', { bubbles: true }))
  }

  /** keep the grip in place while the editor scrolls */
  function onScroll() { placeHandle() }

  onBeforeUnmount(() => {
    window.removeEventListener('mousemove', onResizeMove)
    window.removeEventListener('mouseup', onResizeUp)
    const prev = selected.value
    if (prev) prev.classList.remove('img-selected')
  })

  return {
    selected,
    handle,
    preview,
    placeHandle,
    onEditorMouseDown,
    onEditorDblClick,
    onResizeDown,
    onScroll,
    closePreview
  }
}
