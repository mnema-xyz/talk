<script setup lang="ts">
import type { PropType } from 'vue'
import type { RoundChoice } from '../lib/rounds'

// The seconds before "Like last time" goes out, above the composer where the
// member just pressed. Nothing was sent yet, so undo has nothing to take back.
defineProps({ choice: { type: Object as PropType<RoundChoice>, required: true } })
const emit = defineEmits<{ undo: [] }>()
</script>

<template>
  <div class="mb-1.5 flex items-center gap-2 rounded-lg border border-mnema-border bg-mnema-elevated py-1 pl-3 pr-1" data-testid="round-waiting">
    <p role="status" class="line-clamp-2 min-w-0 flex-1 wrap-anywhere text-sm text-mnema-text">{{ $t('round.waiting', { text: choice.text }) }}</p>
    <button type="button" class="btn btn-ghost min-h-9 shrink-0 font-semibold text-mnema-accent max-md:min-h-11" data-testid="round-undo" :aria-label="$t('round.undoAsk')" @click="emit('undo')">{{ $t('common.undo') }}</button>
  </div>
</template>
