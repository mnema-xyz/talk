<script setup lang="ts">
// The loudness bars of a recording or a voice message and the one slider over
// them, in steps of five seconds for the keyboard.
import { computed } from 'vue'
import type { PropType } from 'vue'

const STEP_SECONDS = 5

const props = defineProps({
  bars: { type: Array as PropType<number[]>, required: true },
  position: { type: Number, required: true },
  duration: { type: Number, required: true },
  label: { type: String, required: true },
  spoken: { type: String, required: true },
  // The colour of the bars not played yet, which depends on what lies under them.
  restClass: { type: String, default: 'bg-mnema-border-field' }
})
const emit = defineEmits<{ seek: [seconds: number] }>()

const played = computed(() => Math.round(props.position / props.duration * props.bars.length))

function onKey(e: KeyboardEvent) {
  if (e.altKey || e.ctrlKey || e.metaKey) return
  const to: Record<string, number> = {
    ArrowLeft: props.position - STEP_SECONDS,
    ArrowDown: props.position - STEP_SECONDS,
    PageDown: props.position - STEP_SECONDS,
    ArrowRight: props.position + STEP_SECONDS,
    ArrowUp: props.position + STEP_SECONDS,
    PageUp: props.position + STEP_SECONDS,
    Home: 0,
    End: props.duration
  }
  const next = to[e.key]
  if (next === undefined) return
  e.preventDefault()
  emit('seek', next)
}
</script>

<template>
  <div class="relative rounded-sm has-focus-visible:ring-2 has-focus-visible:ring-mnema-accent">
    <div class="flex h-8 items-center justify-between overflow-hidden" aria-hidden="true">
      <span
        v-for="(height, i) in bars"
        :key="i"
        :class="['w-[3px] shrink-0 rounded-sm', i < played ? 'bg-mnema-accent' : restClass]"
        :style="{ height: `${height}px` }"
        :data-played="i < played || undefined"
      />
    </div>
    <!-- Unseen, over the bars. Its thumb is a hair wide, so a tap lands where it was made. -->
    <input
      type="range"
      min="0"
      :max="duration"
      step="any"
      :value="position"
      class="absolute inset-0 m-0 h-full! w-full touch-pan-y opacity-0 [&::-moz-range-thumb]:w-px! [&::-webkit-slider-thumb]:w-px!"
      :aria-label="label"
      :aria-valuetext="spoken"
      @input="emit('seek', Number(($event.target as HTMLInputElement).value))"
      @keydown="onKey"
    >
  </div>
</template>
