<script setup lang="ts">
import GuestMark from '../../shared/components/GuestMark.vue'
import type { PropType } from 'vue'
import type { TalkParticipant } from '../../shared/components/presentationTypes'
// Who is in a Talk and since when: the list of the "N participants" popover in
// the Talk header and of the overview that a member's profile opens. Arrow
// keys move between the rows; a row selects its member.
import { computed } from 'vue'
import { Camera, MonitorUp } from '@lucide/vue'
import { useVoiceStore } from '../../stores/voice'
import UserAvatar from '../../shared/components/UserAvatar.vue'
import VoiceTimer from './VoiceTimer.vue'
import MuteMarks from '../../shared/components/MuteMarks.vue'
import TalkLeaderMark from './TalkLeaderMark.vue'
import { voiceRows } from '../../shared/lib/guestDoor'
import { guestFacingName } from '../../shared/lib/guestName'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { useGuestMembershipStore } from '../../stores/guestMembership'

const props = defineProps({
  users: { type: Array as PropType<TalkParticipant[]>, required: true },
  // When the room got its first member (ISO), for the total time.
  startedAt: { type: String, default: '' },
  /** The leader of a temporary Talk, marked in the list. */
  leaderId: { type: String, default: '' }
})
const emit = defineEmits<{ select: [user: TalkParticipant] }>()

const voiceStore = useVoiceStore()
const door = useGuestDoorStore()
const membership = useGuestMembershipStore()
const listed = computed(() => voiceRows(props.users, door.open))

function onKeydown(e: KeyboardEvent) {
  const items = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="menuitem"]')]
  const i = items.findIndex(el => el === document.activeElement)
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    items[(i + 1) % items.length]?.focus()
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    items[(i - 1 + items.length) % items.length]?.focus()
  }
}
</script>

<template>
  <div role="menu" :aria-label="$t('talk.participantsDetails')" @keydown="onKeydown">
    <div class="flex items-center justify-between px-2 pb-1.5 pt-1 text-xs text-mnema-tertiary">
      <span class="font-semibold uppercase tracking-wide">{{ $t('talk.participants', { count: users.length }) }}</span>
      <span v-if="startedAt" class="flex items-center gap-1">{{ $t('talk.runningFor') }} <VoiceTimer :since="startedAt" class="text-mnema-text" /></span>
    </div>
    <p v-if="!users.length" class="px-2 py-1.5 text-sm text-mnema-tertiary">{{ $t('voice.noOneInVoice') }}</p>
    <template v-for="row in listed" :key="row.key">
    <div v-if="row.heading" role="presentation" data-testid="talk-guests-heading" class="px-2 pt-2 text-xs font-semibold uppercase tracking-wide text-mnema-tertiary">{{ $t('guestDoor.guestsHeading') }}</div>
    <button
      v-else-if="row.user"
      type="button"
      role="menuitem"
      tabindex="-1"
      :data-participant="row.user.username"
      class="flex h-10 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm transition-colors hover:bg-mnema-hover focus:outline-hidden focus-visible:bg-mnema-hover"
      @click="emit('select', row.user)"
    >
      <UserAvatar :user="row.user" size="sm" :is-speaking="voiceStore.isSpeaking(row.user.id)" />
      <span class="flex min-w-0 flex-1 flex-col leading-[18px]">
        <span class="flex min-w-0 items-center gap-1"><span class="truncate font-medium text-mnema-text">{{ guestFacingName(row.user) }}</span><GuestMark v-if="row.user.is_guest" :size="14" /><TalkLeaderMark v-if="leaderId && row.user.id === leaderId" /></span>
        <span v-if="!row.user.is_guest" class="truncate font-mono text-xs text-mnema-tertiary">@{{ row.user.username }}</span>
          <span v-if="row.user.is_guest && membership.asked(row.user.id)" class="text-[11px] leading-4 text-mnema-tertiary" data-testid="guest-would-like">{{ $t('guestDoor.wouldLike') }}</span>
      </span>
      <span v-if="voiceStore.mediaState[row.user.id]?.screen" class="shrink-0 text-mnema-accent" role="img" :aria-label="$t('talk.sharingScreen')"><MonitorUp class="h-3.5 w-3.5" /></span>
      <span v-if="voiceStore.mediaState[row.user.id]?.camera" class="shrink-0 text-mnema-accent" role="img" :aria-label="$t('talk.cameraOn')"><Camera class="h-3.5 w-3.5" /></span>
      <MuteMarks :muted="voiceStore.muteStateOf(row.user.id).muted" :deafened="voiceStore.muteStateOf(row.user.id).deafened" />
      <VoiceTimer :since="row.user.joined_at" class="text-xs text-mnema-tertiary" />
    </button>
    </template>
  </div>
</template>
