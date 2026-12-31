<script setup lang="ts">
// The microphone in a composer. A tap starts a recording and a hold records as
// long as it lasts; both end in the preview. In a Talk it stays reachable and
// says why it does not record.
import { onBeforeUnmount } from 'vue'
import { Mic } from '@lucide/vue'

defineProps({
  // The browser is asking for the microphone.
  busy: { type: Boolean, default: false },
  inTalk: { type: Boolean, default: false }
})
const emit = defineEmits<{ start: []; release: [] }>()

/** A click this soon after a pointer was the pointer's own; a keyboard or a screen reader clicks without one. */
const OWN_CLICK_MS = 700
let pointerAt = Number.NEGATIVE_INFINITY
/** The microphone takes the place of the send button: the second half of a double click on that one starts nothing. */
const FRESH_MS = 400
const shownAt = performance.now()
const fresh = () => performance.now() - shownAt < FRESH_MS

// The recording takes the button's place while the finger is still down: the whole window is asked for its end.
function onPointerEnd() {
  removeEventListener('pointerup', onPointerEnd)
  removeEventListener('pointercancel', onPointerEnd)
  pointerAt = performance.now()
  emit('release')
}
onBeforeUnmount(() => {
  removeEventListener('pointerup', onPointerEnd)
  removeEventListener('pointercancel', onPointerEnd)
})

function onPointerDown(e: PointerEvent) {
  if (e.button !== 0 || !e.isPrimary || fresh()) return
  pointerAt = performance.now()
  addEventListener('pointerup', onPointerEnd)
  addEventListener('pointercancel', onPointerEnd)
  emit('start')
}

function onClick() {
  if (performance.now() - pointerAt > OWN_CLICK_MS && !fresh()) emit('start')
}
</script>

<template>
  <button
    type="button"
    data-voice-record
    :class="[
      'focus-ring w-8 h-8 max-md:w-11 max-md:h-11 flex items-center justify-center shrink-0 touch-none select-none rounded-full transition [-webkit-touch-callout:none]',
      inTalk ? 'text-mnema-tertiary opacity-55' : 'text-mnema-text hover:bg-mnema-surface'
    ]"
    :aria-disabled="inTalk || undefined"
    :aria-busy="busy || undefined"
    :aria-label="$t('voiceRecorder.record')"
    v-tooltip="$t('voiceRecorder.record')"
    @pointerdown="onPointerDown"
    @click="onClick"
    @contextmenu.prevent
  >
    <Mic class="w-5 h-5" />
  </button>
</template>
