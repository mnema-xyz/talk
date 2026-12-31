<script setup lang="ts">
import type { PropType } from 'vue'
import { computed, useId, useTemplateRef } from 'vue'
import { Volume2 } from '@lucide/vue'
import type { Message } from '../../types/domain'
import MarkdownContent from '../../shared/components/MarkdownContent.vue'
import UserAvatar from '../../shared/components/UserAvatar.vue'
import { useRoundCard } from '../composables/useRoundCard'
import { ignoreHeldKey } from '../composables/useSwapGuard'
import { useKeepFocus } from '../../shared/composables/useKeepFocus'
import { dotted, roundTime } from '../lib/roundText'

// "Who's in?": the question (the text of the message), when and where, who is
// in, and what the reader can do about it. A state this page does not know is
// shown without buttons.
const props = defineProps({
  msg: { type: Object as PropType<Message>, required: true }
})

const { round, view, isIn, status, offers, busy, now, row, shown, spoken, talk, inTalk, canJoin, join, answer, goAhead, callOff, buttons, swap } = useRoundCard(() => props.msg)
const { ready: pressable, guards } = swap
// A press on a button that then goes away leaves the focus on the card.
const card = useTemplateRef<HTMLElement>('card')
useKeepFocus(card, () => buttons.value)
const statusId = useId()
const ended = computed(() => view.value.phase !== 'open')
const ready = computed(() => !ended.value && view.value.enough)
const line = computed(() => dotted(roundTime(round.value.start_time, now.value), talk.value?.name))
const button = 'btn min-h-11 px-3.5 text-[0.9375rem] whitespace-normal wrap-anywhere hyphens-auto'
</script>

<template>
  <div
    ref="card"
    tabindex="-1"
    role="group"
    data-testid="round"
    :data-state="round.state"
    :aria-label="$t('round.title')"
    :aria-busy="busy ? 'true' : 'false'"
    :class="['mt-1.5 flex w-full max-w-[340px] select-text flex-col gap-3.5 rounded-[14px] border p-4', ready ? 'border-mnema-accent bg-mnema-accent-subtle' : 'border-mnema-border bg-mnema-raised']"
  >
    <div>
      <MarkdownContent :content="msg.content" :mention-roles="msg.mention_roles ?? []" :class="['font-bold [&_.markdown-body]:text-lg! [&_.markdown-body]:leading-6!', ended ? 'text-mnema-tertiary!' : '']" />
      <p :class="['mt-0.5 wrap-anywhere text-sm', ended ? 'text-mnema-tertiary' : 'text-mnema-muted']" data-testid="round-when">{{ line }}</p>
    </div>

    <div>
      <p class="sr-only" data-testid="round-people">{{ spoken }}</p>
      <div aria-hidden="true" :class="['flex flex-wrap items-center gap-[7px]', ended ? 'opacity-60' : '']">
        <span v-tooltip.visual="msg.display_name || msg.username"><UserAvatar :user="msg" size="sm" class="block!" /></span>
        <span class="mx-[3px] h-[22px] w-px bg-mnema-border-strong"></span>
        <span v-for="person in shown" :key="person.id" v-tooltip.visual="person.name" data-testid="round-in"><UserAvatar :user="person.member" size="sm" class="block!" /></span>
        <span v-if="row.more" class="flex h-8 min-w-8 items-center justify-center rounded-full bg-mnema-surface px-1.5 text-xs font-semibold tabular-nums text-mnema-muted" data-testid="round-in-more">+{{ row.more }}</span>
        <span v-for="n in row.empty" :key="`empty-${n}`" class="h-8 w-8 shrink-0 rounded-full border-2 border-dashed border-mnema-border-field" data-testid="round-empty"></span>
      </div>
    </div>

    <p :id="statusId" :class="['text-[0.9375rem] font-semibold', ready ? 'text-mnema-mint' : 'text-mnema-text']" data-testid="round-status">{{ status }}</p>
    <p v-if="offers.blocked" class="text-xs text-mnema-tertiary" data-testid="round-cannot-answer">{{ $t('round.cannotAnswer') }}</p>

    <!-- The buttons take each other's place: for a moment after that none of them takes a press (useSwapGuard). -->
    <div v-if="offers.answer || offers.callOff" :class="['flex flex-wrap gap-2', pressable ? '' : 'opacity-60']" data-testid="round-buttons" v-bind="guards" @keydown="ignoreHeldKey">
      <template v-if="offers.join">
        <button v-if="canJoin" type="button" :class="[button, 'btn-primary w-full text-base! font-semibold']" data-testid="round-join" :aria-disabled="pressable ? undefined : 'true'" @click="join"><Volume2 class="h-[18px] w-[18px] shrink-0" aria-hidden="true" />{{ $t('round.join') }}</button>
        <p v-else-if="inTalk" class="w-full text-sm text-mnema-muted" data-testid="round-in-talk">{{ $t('round.inTalk') }}</p>
      </template>
      <button
        v-if="offers.answer"
        type="button"
        data-testid="round-answer"
        :class="[button, 'w-full', isIn ? (view.enough ? 'btn-ghost' : 'btn-secondary') : 'btn-primary text-base! font-semibold']"
        :aria-disabled="busy || !pressable ? 'true' : undefined"
        :aria-describedby="statusId"
        @click="answer"
      >{{ isIn ? $t('round.sayOut') : $t('round.sayIn') }}</button>
      <button v-if="offers.goAhead" type="button" :class="[button, 'btn-primary font-semibold']" data-testid="round-go" :aria-disabled="busy || !pressable ? 'true' : undefined" :aria-describedby="statusId" @click="goAhead">{{ $t('round.goAhead') }}</button>
      <button v-if="offers.callOff" type="button" :class="[button, 'btn-ghost']" data-testid="round-call-off" :aria-disabled="busy || !pressable ? 'true' : undefined" @click="callOff">{{ $t('round.callOff') }}</button>
    </div>
  </div>
</template>
