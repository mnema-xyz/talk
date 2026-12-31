<script setup lang="ts">
// A panel that stands on the composer. It is a dialog like the others (focus
// stays in it, Escape closes it), without dimming the chat behind it.
import { shallowRef } from 'vue'
import { useDialog } from '../../shared/composables/useDialog'
import { useDismissable } from '../../shared/composables/useDismissable'
import { menuHost } from '../../shared/lib/floatingPosition'

defineProps<{ left: number; bottom: number; maxHeight: number; labelledby: string }>()
const emit = defineEmits<{ close: [] }>()

const panel = shallowRef<HTMLElement | null>(null)
useDialog(panel, { onClose: () => emit('close'), covers: false })
// A press on the button that opened it is that button's to answer.
useDismissable(() => [panel.value, ...document.querySelectorAll('[data-round-button]')], () => emit('close'), { escape: false })
</script>

<template>
  <Teleport :to="menuHost()">
    <div
      ref="panel"
      role="dialog"
      tabindex="-1"
      :aria-labelledby="labelledby"
      data-testid="round-panel"
      :style="{ left: `${left}px`, bottom: `${bottom}px`, maxHeight: `${maxHeight}px` }"
      class="pop-in fixed z-40 w-[420px] max-w-[calc(100vw-1rem)] origin-bottom-left! overflow-y-auto rounded-2xl border border-mnema-border bg-mnema-elevated px-5 pb-5 pt-4 shadow-2xl focus:outline-hidden"
    >
      <slot />
    </div>
  </Teleport>
</template>
