<script setup lang="ts">
import type { PropType } from 'vue'
import type { ContextMenuItem } from '../../shared/components/menuTypes'
import { ref } from 'vue'
import type { RoundChoice } from '../lib/rounds'
import { Plus, ChartNoAxesColumn, Users } from '@lucide/vue'
import ContextMenu from '../../shared/components/ContextMenu.vue'
import RoundAgain from './RoundAgain.vue'

// The tools in front of the composer's field: "+" (a file, or on a phone the
// menu with file, poll and "send later") and the poll button.
const props = defineProps({
  hasPlus: { type: Boolean, default: false },
  compact: { type: Boolean, default: false },
  canSend: { type: Boolean, default: false },
  sending: { type: Boolean, default: false },
  uploadLabel: { type: String, default: '' },
  plusItems: { type: Array as PropType<ContextMenuItem[]>, default: () => [] },
  // "Who's in?" can be asked here, its form is open, and what was asked last.
  rounds: { type: Boolean, default: false },
  roundOpen: { type: Boolean, default: false },
  roundAgain: { type: Object as PropType<RoundChoice | null>, default: null }
})
const emit = defineEmits<{ upload: []; poll: []; round: []; 'round-again': [shownAt: Date] }>()

const plusButton = ref<HTMLElement | null>(null)
const plusMenuOpen = ref(false)
function onPlus() {
  if (props.compact) plusMenuOpen.value = !plusMenuOpen.value
  else emit('upload')
}
function askAgain(shownAt: Date) {
  plusMenuOpen.value = false
  plusButton.value?.focus()
  emit('round-again', shownAt)
}
</script>

<template>
  <button
    v-if="hasPlus"
    ref="plusButton"
    type="button"
    data-testid="composer-plus"
    @click="onPlus"
    :disabled="compact ? false : sending"
    :aria-haspopup="compact ? 'menu' : undefined"
    :aria-expanded="compact ? (plusMenuOpen ? 'true' : 'false') : undefined"
    class="focus-ring w-8 h-8 max-md:w-11 max-md:h-11 flex items-center justify-center shrink-0 rounded-full hover:bg-mnema-surface text-mnema-tertiary hover:text-mnema-text transition disabled:opacity-50"
    v-tooltip="uploadLabel"
    :aria-label="uploadLabel"
  >
    <Plus class="w-5 h-5" />
  </button>
  <ContextMenu v-if="compact" v-model="plusMenuOpen" :anchor="plusButton" :items="plusItems" :aria-label="$t('chat.moreActions')">
    <template #header><RoundAgain v-if="rounds && roundAgain" :choice="roundAgain" @ask="askAgain" /></template>
  </ContextMenu>

  <button
    v-if="canSend && !compact"
    type="button"
    data-testid="poll-button"
    @click="emit('poll')"
    :disabled="sending"
    class="focus-ring w-8 h-8 max-md:w-11 max-md:h-11 flex items-center justify-center shrink-0 rounded-full hover:bg-mnema-surface text-mnema-tertiary hover:text-mnema-text transition disabled:opacity-50"
    v-tooltip="$t('poll.create')"
    :aria-label="$t('poll.create')"
  >
    <ChartNoAxesColumn class="w-5 h-5" />
  </button>
  <button
    v-if="rounds && !compact"
    type="button"
    data-testid="round-button"
    data-round-button
    aria-haspopup="dialog"
    :aria-expanded="roundOpen ? 'true' : 'false'"
    @click="emit('round')"
    :disabled="sending"
    :class="['focus-ring w-8 h-8 max-md:w-11 max-md:h-11 flex items-center justify-center shrink-0 rounded-full transition disabled:opacity-50', roundOpen ? 'bg-mnema-accent-subtle text-mnema-accent' : 'hover:bg-mnema-surface text-mnema-tertiary hover:text-mnema-text']"
    v-tooltip="$t('round.title')"
    :aria-label="$t('round.title')"
  >
    <Users class="w-5 h-5" />
  </button>
</template>
