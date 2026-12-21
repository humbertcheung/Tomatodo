<script setup>
/**
 * The right-click menu of the note editors.
 *
 * It replaces the browser's own menu: an image can be copied, a text
 * selection can be copied, and the empty space offers to clear the note
 * (with a confirmation — that one cannot be undone).
 */
defineProps({
  open: { type: Boolean, default: false },
  x: { type: Number, default: 0 },
  y: { type: Number, default: 0 },
  items: { type: Array, default: () => [] }
})
const emit = defineEmits(['close', 'pick'])
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="ctx-backdrop" @click="emit('close')" @contextmenu.prevent="emit('close')">
      <div class="popover note-menu" :style="{ left: x + 'px', top: y + 'px' }" @click.stop>
        <button
          v-for="it in items"
          :key="it.id"
          class="pop-item"
          :class="{ danger: it.danger }"
          @click="emit('pick', it.id)"
        >
          {{ it.label }}
        </button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* above the sticky note popup (300) — the menu opens INSIDE the popup too,
   and must not disappear behind it (the formula menu uses 320 as well) */
.ctx-backdrop { position: fixed; inset: 0; z-index: 320; }
.note-menu { min-width: 132px; padding: 4px; }
.pop-item {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 6px 10px;
  border: none;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--fg-text);
  font-size: var(--fs-sm);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--t-fast);
}
.pop-item:hover { background: var(--bg-hover); }
.pop-item.danger { color: var(--danger); }
.pop-item.danger:hover { background: color-mix(in srgb, var(--danger) 14%, transparent); }
</style>
