<script setup lang="ts">
import type { PropType } from 'vue'
import { computed } from 'vue'
import { startOf, type RoundChoice } from '../lib/rounds'
import { dotted, roundTime } from '../lib/roundText'
import { talkInList } from '../lib/roundTalks'
import { roundNow } from '../lib/roundClock'
import { t } from '../../i18n'

// "Like last time" at the top of the "+" menu: the last question, and one
// button that asks it again. It is a row of that menu for the arrow keys.
const props = defineProps({ choice: { type: Object as PropType<RoundChoice>, required: true } })
const emit = defineEmits<{ ask: [] }>()

const line = computed(() => dotted(
  props.choice.when === 'now' ? t('round.now') : roundTime(startOf(props.choice.when, roundNow()), roundNow()),
  t('round.people', { count: props.choice.needed }),
  talkInList(props.choice.talkId)?.name
))
</script>

<template>
  <div role="presentation" class="mb-1.5 flex max-w-[calc(100vw-2.5rem)] flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-mnema-accent/35 bg-mnema-accent-subtle py-2.5 pl-3 pr-2.5" data-testid="round-again">
    <div class="min-w-32 flex-1" aria-hidden="true">
      <div class="text-[0.8125rem] text-mnema-muted">{{ $t('round.again') }}</div>
      <div v-full-text class="line-clamp-2 wrap-anywhere text-base font-semibold text-mnema-text">{{ choice.text }}</div>
      <div class="wrap-anywhere text-sm text-mnema-muted">{{ line }}</div>
    </div>
    <button
      type="button"
      role="menuitem"
      tabindex="-1"
      data-menu-nav
      data-testid="round-ask-again"
      class="btn btn-primary min-h-11 max-w-full px-4 text-[0.9375rem] font-semibold"
      :aria-label="$t('round.askAgain', { summary: `${choice.text}, ${line}` })"
      @click="emit('ask')"
    >{{ $t('round.ask') }}</button>
  </div>
</template>
