<script setup lang="ts">
import type { PropType } from 'vue'
import type { RoundChoice } from '../lib/rounds'

// The seconds before "Like last time" goes out, above the composer where the
// member just pressed. Nothing was sent yet, so undo has nothing to take back.
// The live region is there before its words are: only then are they read out.
defineProps({ choice: { type: Object as PropType<RoundChoice | null>, default: null } })
const emit = defineEmits<{ undo: [] }>()
</script>

<template>
  <div :class="choice ? 'mb-1.5 flex flex-wrap items-center gap-x-2 rounded-lg border border-mnema-border bg-mnema-elevated py-1 pl-3 pr-1' : 'sr-only'">
    <p v-full-text role="status" class="line-clamp-3 min-w-[min(10rem,100%)] flex-1 wrap-break-word text-sm text-mnema-text" data-testid="round-waiting">{{ choice ? $t('round.waiting', { text: choice.text }) : '' }}</p>
    <button v-if="choice" type="button" class="btn btn-ghost ml-auto min-h-9 shrink-0 font-semibold text-mnema-accent max-md:min-h-11" data-testid="round-undo" :aria-label="$t('round.undoAsk')" @click="emit('undo')">{{ $t('common.undo') }}</button>
  </div>
</template>
