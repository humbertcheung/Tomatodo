<script setup>
/**
 * The big image preview — opened by double clicking an image inside a note.
 * The close button sits in the top right corner of the frame.
 */
import { X } from 'lucide-vue-next'
import { t } from '../i18n'

defineProps({
  src: { type: String, default: '' },
  open: { type: Boolean, default: false }
})
const emit = defineEmits(['close'])
</script>

<template>
  <Teleport to="body">
    <div v-if="open && src" class="lightbox" @click.self="emit('close')">
      <div class="lb-frame">
        <button class="lb-close" :aria-label="t('misc.cancel')" :title="t('misc.cancel')" @click="emit('close')">
          <X :size="18" />
        </button>
        <img class="lb-img" :src="src" :alt="t('task.attachment')" @click="emit('close')" />
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.lightbox {
  position: fixed;
  inset: 0;
  z-index: 460;
  background: rgba(8, 8, 14, 0.82);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px;
  animation: lb-in var(--t-fast) var(--ease);
}
@keyframes lb-in { from { opacity: 0; } to { opacity: 1; } }
.lb-frame {
  position: relative;
  max-width: 100%;
  max-height: 100%;
  display: flex;
}
.lb-img {
  max-width: 100%;
  max-height: calc(100vh - 80px);
  object-fit: contain;
  border-radius: var(--r-md);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
  cursor: zoom-out;
}
.lb-close {
  position: absolute;
  top: -12px;
  right: -12px;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: var(--r-full);
  background: rgba(255, 255, 255, 0.92);
  color: #1f2430;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
  transition: background var(--t-fast), transform var(--t-fast);
  z-index: 2;
}
.lb-close:hover { background: #fff; transform: scale(1.06); }
</style>
