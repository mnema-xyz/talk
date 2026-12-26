<script setup lang="ts">
// "Leo wants to hop in". Nobody has checked that name, so it stands in
// quotation marks and as plain text. No button takes the focus and no key
// answers: letting somebody in is always a press of its own button.
import { Check } from '@lucide/vue'
import { useChatStore } from '../../stores/chat'
import { useGuestRequestsStore, type GuestQuestion } from '../../stores/guestRequests'
import { t } from '../../i18n'
import { initialOf } from '../lib/initial'
import GuestMark from './GuestMark.vue'

const chat = useChatStore()
const requests = useGuestRequestsStore()

/** A second click on the spot where an answered question was must not answer the next one. */
const SETTLE_MS = 600

function place(question: GuestQuestion): string {
  const name = chat.allChannels.find(channel => channel.id === question.channel_id)?.name ?? ''
  if (!name) return t('guestDoor.askWhereUnknown')
  return t(question.scope === 'post' ? 'guestDoor.askWherePost' : 'guestDoor.askWhere', { place: name })
}

function answer(event: MouseEvent, id: string, allow: boolean) {
  if (event.detail > 1 || Date.now() - requests.shiftedAt < SETTLE_MS) return
  void requests.answer(id, allow)
}
</script>

<template>
  <!-- Always in the page, so a screen reader hears what is added to it. -->
  <div class="sr-only" role="log" aria-live="assertive" data-testid="guest-request-announce">
    <p v-for="question in requests.questions" :key="question.id">{{ $t('guestDoor.askAnnounce', { name: question.name }) }}</p>
  </div>
  <ul v-if="requests.questions.length" class="flex max-h-[45vh] shrink-0 flex-col gap-2 overflow-y-auto px-4 py-2 max-md:px-2" data-testid="guest-requests">
    <li
      v-for="question in requests.questions"
      :key="question.id"
      class="flex flex-wrap items-center gap-x-3.5 gap-y-2 rounded-xl border border-mnema-border bg-mnema-elevated px-4 py-3"
      data-testid="guest-request"
    >
      <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-mnema-surface text-sm font-semibold text-mnema-muted" aria-hidden="true">{{ initialOf(question.name) }}</span>
      <div class="min-w-0 flex-1 basis-40">
        <p class="text-sm font-semibold text-mnema-text wrap-anywhere">{{ $t('guestDoor.askName', { name: question.name }) }} <GuestMark class="align-text-bottom" /> {{ $t('guestDoor.askRest') }}</p>
        <p class="text-[13px] leading-[18px] text-mnema-tertiary wrap-anywhere">{{ place(question) }}</p>
      </div>
      <div class="ml-auto flex shrink-0 items-center gap-2">
        <button type="button" class="btn btn-secondary max-md:min-h-11" data-testid="guest-request-no" :disabled="requests.answering[question.id]" :aria-label="$t('guestDoor.askNoNamed', { name: question.name })" @click="answer($event, question.id, false)">{{ $t('guestDoor.askNo') }}</button>
        <button type="button" class="btn btn-primary max-md:min-h-11" data-testid="guest-request-yes" :disabled="requests.answering[question.id]" :aria-label="$t('guestDoor.askYesNamed', { name: question.name })" @click="answer($event, question.id, true)">
          <Check class="h-4 w-4" aria-hidden="true" />{{ $t('guestDoor.askYes') }}
        </button>
      </div>
    </li>
  </ul>
</template>
