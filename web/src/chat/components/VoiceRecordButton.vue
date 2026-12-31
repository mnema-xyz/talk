<script setup lang="ts">
// The microphone in a composer. A tap starts a recording and a hold records as
// long as it lasts; both end in the preview. In a Talk it stays reachable and
// says why it does not record. While a recording runs elsewhere on the page (a
// thread beside its channel) it says so: one here ends that one.
import { onBeforeUnmount } from 'vue'
import { Mic } from '@lucide/vue'
import { ignoreHeldKey, useSwapGuard } from '../composables/useSwapGuard'

const props = defineProps({
  // The browser is asking for the microphone.
  busy: { type: Boolean, default: false },
  inTalk: { type: Boolean, default: false },
  elsewhere: { type: Boolean, default: false },
  // It took the place of a send button that could be pressed.
  afterSend: { type: Boolean, default: false },
  // The tools of the field do not count yet.
  waiting: { type: Boolean, default: false }
})
const emit = defineEmits<{ start: []; release: [] }>()

/** A click this soon after a pointer was the pointer's own; a keyboard or a screen reader clicks without one. */
const OWN_CLICK_MS = 700
let pointerAt = Number.NEGATIVE_INFINITY
// The second half of a double click on the send button records nothing. A page that was just loaded has no such press.
const { ready, guards } = useSwapGuard(() => '', props.afterSend)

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
  if (e.button !== 0 || !e.isPrimary) return
  pointerAt = performance.now()
  addEventListener('pointerup', onPointerEnd)
  addEventListener('pointercancel', onPointerEnd)
  emit('start')
}

function onClick() {
  if (performance.now() - pointerAt > OWN_CLICK_MS) emit('start')
}
</script>

<template>
  <button
    type="button"
    data-voice-record
    :class="[
      'focus-ring relative w-8 h-8 max-md:w-11 max-md:h-11 flex items-center justify-center shrink-0 touch-none select-none rounded-full transition [-webkit-touch-callout:none]',
      inTalk ? 'text-mnema-tertiary opacity-55' : ready ? 'text-mnema-text hover:bg-mnema-surface' : 'text-mnema-text opacity-50'
    ]"
    :aria-disabled="inTalk || waiting || !ready || undefined"
    :aria-busy="busy || undefined"
    :aria-label="$t(elsewhere ? 'voiceRecorder.recordHere' : 'voiceRecorder.record')"
    v-tooltip="$t(elsewhere ? 'voiceRecorder.recordHere' : 'voiceRecorder.record')"
    v-bind="guards"
    @pointerdown="onPointerDown"
    @click="onClick"
    @keydown="ignoreHeldKey"
    @contextmenu.prevent
  >
    <Mic class="w-5 h-5" />
    <span v-if="elsewhere" class="absolute right-1 top-1 h-2 w-2 rounded-full bg-mnema-danger max-md:right-2 max-md:top-2" aria-hidden="true" data-voice-elsewhere />
  </button>
</template>
