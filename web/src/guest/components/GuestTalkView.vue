<script setup lang="ts">
import { computed, provide, shallowRef } from 'vue'
import { HeadphoneOff, Headphones, MessageSquare, Mic, MicOff, PhoneOff, Volume2 } from '@lucide/vue'
import type { GuestMe, GuestchatMessage } from '../../types/rest'
import type { GuestLiveStatus, GuestVoiceParticipant } from '../lib/guestLive'
import type { GuestMicState } from '../lib/guestCall'
import type { SeatLoss } from '../composables/useGuestTalk'
import { initialsOf } from '../lib/guestText'
import GuestMark from '../../shared/components/GuestMark.vue'
import GuestAvatar from './GuestAvatar.vue'
import GuestMessageFeed from './GuestMessageFeed.vue'
import GuestComposer from './GuestComposer.vue'
import { GUEST_TALK } from '../lib/guestTalkKey'

const props = defineProps<{
  me: GuestMe
  communityName: string
  participants: readonly GuestVoiceParticipant[]
  elapsedLabel: string
  micState: GuestMicState
  muted: boolean
  deafened: boolean
  canSpeak: boolean
  voiceNotice: string
  soundBlocked: boolean
  seated: boolean
  seatLoss: SeatLoss
  messages: readonly GuestchatMessage[]
  canWrite: boolean
  canReact: boolean
  locked: boolean
  hasMore: boolean
  loadingOlder: boolean
  sending: boolean
  replyTo: GuestchatMessage | null
  typingList: readonly string[]
  errorMsg: string
  liveStatus: GuestLiveStatus
}>()

const emit = defineEmits<{
  toggleMute: []
  toggleDeafen: []
  leave: []
  loadOlder: []
  reply: [message: GuestchatMessage]
  cancelReply: []
  send: [text: string, done: (ok: boolean) => void]
  edit: [id: string, text: string]
  delete: [id: string]
  react: [id: string, emoji: string]
  typing: []
  rejoin: []
  resumeSound: []
}>()

const showDesktopChat = shallowRef(true)

// A voice message in the Talk's chat plays only by a tap, and pauses on joining.
provide(GUEST_TALK, () => (props.seated ? props.me.channel_id : ''))

const communityLabel = computed(() => props.communityName || 'Mnema Talk')
const communityInitial = computed(() => initialsOf(communityLabel.value).slice(0, 1))
const isListenOnly = computed(() => props.canSpeak && props.micState !== 'granted')
</script>

<template>
  <div class="h-full w-full flex overflow-hidden" data-testid="guest-talk-view">
    <!-- Desktop sidebar (GuestTalkDesktop) -->
    <aside
      :aria-label="$t('guest.talk.peopleLabel')"
      class="hidden md:flex w-60 shrink-0 bg-mnema-raised border-r border-mnema-hairline flex-col"
    >
      <div class="h-12 shrink-0 border-b border-mnema-hairline flex items-center gap-2.5 px-3">
        <span
          aria-hidden="true"
          class="w-7 h-7 rounded-lg bg-mnema-band text-mnema-mint flex items-center justify-center font-bold text-xs shrink-0"
        >{{ communityInitial }}</span>
        <span v-full-text class="font-semibold text-[0.9375rem] text-mnema-text truncate">{{ communityLabel }}</span>
      </div>

      <div class="flex-1 min-h-0 overflow-y-auto px-2 py-2">
        <div class="px-3 pt-2 pb-1 text-xs font-semibold uppercase tracking-wider text-mnema-muted">
          {{ $t('guest.talk.inTalkHeading') }}
        </div>
        <div
          v-for="p in participants"
          :key="p.id"
          class="flex items-center gap-2.5 h-9.5 px-2.5 rounded-lg min-w-0"
        >
          <GuestAvatar :id="p.id" :name="p.displayName" :avatar-url="p.avatarUrl" :is-guest="p.isGuest" size="sm" />
          <span class="text-sm text-mnema-text truncate min-w-0">
            {{ p.id === me.id ? $t('guest.you', { name: p.displayName }) : p.displayName }}
          </span>
          <GuestMark v-if="p.isGuest" :size="14" />
        </div>
      </div>

      <slot name="membership" :card="true" />
    </aside>

    <!-- Main Talk + chat column -->
    <main class="flex-1 min-w-0 h-full flex flex-col">
      <!-- Header -->
      <header class="h-14 md:h-12 shrink-0 flex items-center gap-2.5 px-4 border-b border-mnema-hairline">
        <span
          aria-hidden="true"
          class="hidden md:flex w-8 h-8 rounded-lg bg-mnema-band border border-mnema-mint/30 text-mnema-mint items-center justify-center shrink-0"
        >
          <Volume2 class="w-4 h-4" />
        </span>
        <Volume2 class="md:hidden w-5 h-5 text-mnema-accent shrink-0" aria-hidden="true" />
        <h1 v-full-text class="text-[1.0625rem] md:text-base font-semibold text-mnema-text truncate min-w-0">
          {{ me.place.name }}
        </h1>
        <span
          v-if="elapsedLabel"
          role="timer"
          class="font-mono text-xs text-mnema-tertiary shrink-0 md:order-4"
        >{{ elapsedLabel }}</span>
        <span class="flex-1 md:hidden" />
        <span
          v-if="participants.length"
          class="text-xs leading-4.5 text-mnema-mint border border-mnema-mint/35 bg-mnema-accent-subtle rounded-full px-2 py-0.5 whitespace-nowrap shrink-0 md:order-3"
          data-testid="guest-talk-count"
        >
          <span class="md:hidden">{{ $t('guest.talk.countMobile', { count: participants.length }) }}</span>
          <span class="hidden md:inline">{{ $t('guest.talk.countDesktop', { count: participants.length }) }}</span>
        </span>
        <span class="hidden md:block md:flex-1 md:order-5" />
        <button
          type="button"
          class="hidden md:inline-flex md:order-6 btn btn-icon shrink-0"
          :aria-pressed="showDesktopChat ? 'true' : 'false'"
          :aria-label="showDesktopChat ? $t('guest.talk.closeChat') : $t('guest.talk.openChat')"
          data-testid="guest-talk-chat-toggle"
          @click="showDesktopChat = !showDesktopChat"
        >
          <MessageSquare class="w-4 h-4" aria-hidden="true" />
        </button>
      </header>

      <!-- Mobile guest bar -->
      <div class="md:hidden shrink-0"><slot name="membership" :card="false" /></div>

      <!-- Status banners -->
      <div
        v-if="liveStatus === 'reconnecting'"
        role="status"
        aria-live="polite"
        class="px-4 py-1.5 text-xs text-center bg-mnema-surface border-b border-mnema-hairline text-mnema-muted"
      >
        {{ $t('guest.chat.reconnecting') }}
      </div>
      <div
        v-if="soundBlocked"
        role="alert"
        class="px-4 py-1.5 flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 text-xs text-center bg-mnema-surface border-b border-mnema-hairline text-mnema-muted"
        data-testid="guest-sound-blocked"
      >
        <span>{{ $t('guest.talk.soundBlocked') }}</span>
        <button type="button" class="btn btn-primary min-h-9" data-testid="guest-sound-on" @click="emit('resumeSound')">
          {{ $t('guest.talk.soundOn') }}
        </button>
      </div>
      <div
        v-if="seatLoss"
        role="alert"
        class="px-4 py-1.5 flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 text-xs text-center bg-mnema-surface border-b border-mnema-hairline text-mnema-muted"
        data-testid="guest-seat-lost"
      >
        <span>{{ seatLoss === 'elsewhere' ? $t('guest.talk.seatElsewhere') : voiceNotice || $t('guest.talk.notSeated') }}</span>
        <button type="button" class="btn btn-secondary min-h-9" data-testid="guest-rejoin-button" @click="emit('rejoin')">
          {{ $t('guest.talk.joinAgain') }}
        </button>
      </div>
      <div
        v-else-if="voiceNotice"
        role="status"
        aria-live="polite"
        class="px-4 py-1.5 text-xs text-center bg-mnema-surface border-b border-mnema-hairline text-mnema-muted"
        data-testid="guest-voice-notice"
      >
        {{ voiceNotice }}
      </div>
      <div
        v-else-if="isListenOnly"
        role="status"
        class="px-4 py-1 text-xs text-center bg-mnema-raised border-b border-mnema-hairline text-mnema-muted"
        data-testid="guest-listen-only-notice"
      >
        {{ $t('guest.talk.listenOnlyNotice') }}
      </div>

      <!-- Stage: participant tiles + desktop controls -->
      <div class="min-h-24 md:flex-1 md:min-h-48 flex flex-col justify-between gap-3 p-3 md:p-5 overflow-y-auto">
        <div
          class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2 md:gap-3 md:my-auto"
          data-testid="guest-talk-grid"
        >
          <div
            v-for="p in participants"
            :key="p.id"
            :class="[
              'relative h-29.5 md:h-42.5 min-w-0 rounded-lg bg-mnema-surface border-2 flex items-center justify-center pb-4 md:pb-0 transition-colors motion-reduce:transition-none',
              p.speaking ? 'border-mnema-accent' : 'border-transparent'
            ]"
            :data-participant-id="p.id"
          >
            <GuestAvatar :id="p.id" :name="p.displayName" :avatar-url="p.avatarUrl" :is-guest="p.isGuest" size="lg" class="md:hidden" />
            <GuestAvatar :id="p.id" :name="p.displayName" :avatar-url="p.avatarUrl" :is-guest="p.isGuest" size="xl" class="hidden md:flex" />

            <div class="absolute inset-x-1.5 bottom-2 flex justify-center">
              <span class="inline-flex items-center gap-1.5 max-w-full bg-black/55 rounded-md px-2 py-0.5 text-xs font-semibold text-white">
                <GuestMark v-if="p.isGuest" :size="13" />
                <span class="truncate">{{ p.displayName }}</span>
                <MicOff v-if="p.muted" class="w-3.5 h-3.5 text-mnema-danger shrink-0" :aria-label="$t('guest.talk.mutedBadge')" />
                <HeadphoneOff v-if="p.deafened" class="w-3.5 h-3.5 text-mnema-danger shrink-0" :aria-label="$t('guest.talk.deafenedBadge')" />
              </span>
            </div>
          </div>
        </div>

        <!-- Desktop Talk control bar -->
        <div class="hidden md:flex justify-center pt-2">
          <div
            role="toolbar"
            :aria-label="$t('guest.talk.controlsLabel')"
            class="inline-flex items-center gap-1.5 p-1.5 rounded-full bg-mnema-elevated border border-mnema-border shadow-lg"
            data-testid="guest-talk-toolbar-desktop"
          >
            <button
              v-if="canSpeak"
              type="button"
              :aria-pressed="muted ? 'true' : 'false'"
              :aria-label="muted ? $t('guest.talk.unmute') : $t('guest.talk.mute')"
              :class="['w-10 h-10 rounded-full inline-flex items-center justify-center', muted ? 'bg-mnema-danger/15 text-mnema-danger' : 'bg-mnema-surface text-mnema-text hover:bg-mnema-hover']"
              data-testid="guest-mute-button"
              @click="emit('toggleMute')"
            >
              <MicOff v-if="muted" class="w-5 h-5" aria-hidden="true" />
              <Mic v-else class="w-5 h-5" aria-hidden="true" />
            </button>
            <button
              type="button"
              :aria-pressed="deafened ? 'true' : 'false'"
              :aria-label="deafened ? $t('guest.talk.undeafen') : $t('guest.talk.deafen')"
              :class="['w-10 h-10 rounded-full inline-flex items-center justify-center', deafened ? 'bg-mnema-danger/15 text-mnema-danger' : 'bg-mnema-surface text-mnema-text hover:bg-mnema-hover']"
              data-testid="guest-deafen-button"
              @click="emit('toggleDeafen')"
            >
              <HeadphoneOff v-if="deafened" class="w-5 h-5" aria-hidden="true" />
              <Headphones v-else class="w-5 h-5" aria-hidden="true" />
            </button>
            <span aria-hidden="true" class="w-px h-6 bg-mnema-border mx-0.5" />
            <button
              type="button"
              class="h-10 px-4 rounded-full bg-mnema-danger text-mnema-accent-ink text-sm font-semibold inline-flex items-center gap-2 hover:brightness-110"
              data-testid="guest-leave-button"
              @click="emit('leave')"
            >
              <PhoneOff class="w-4.5 h-4.5" aria-hidden="true" />
              <span>{{ $t('guest.talk.leave') }}</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Talk text chat -->
      <section
        v-show="showDesktopChat"
        :aria-label="$t('guest.chat.regionLabel')"
        class="flex-1 md:flex-none md:h-76 min-h-32 md:min-h-0 border-t border-mnema-hairline flex flex-col"
      >
        <GuestMessageFeed
          :messages="messages"
          :own-user-id="me.id"
          :can-write="canWrite"
          :can-react="canReact"
          :has-more="hasMore"
          :loading-older="loadingOlder"
          :typing-list="typingList"
          :error-msg="errorMsg"
          @load-older="emit('loadOlder')"
          @reply="emit('reply', $event)"
          @edit="(id, text) => emit('edit', id, text)"
          @delete="emit('delete', $event)"
          @react="(id, emoji) => emit('react', id, emoji)"
        />
        <div v-if="seated" class="shrink-0 px-3 pb-2.5 md:px-6 md:pb-4 pt-1">
          <GuestComposer
            :placeholder="$t('guest.chat.placeholderChannel', { name: me.place.name })"
            :can-write="canWrite"
            :locked="locked"
            :sending="sending"
            :reply-to="replyTo"
            @send="(text, done) => emit('send', text, done)"
            @cancel-reply="emit('cancelReply')"
            @typing="emit('typing')"
          />
        </div>
      </section>

      <!-- Mobile floating Talk control bar -->
      <div class="md:hidden shrink-0 flex justify-center pb-4 pt-1">
        <div
          role="toolbar"
          :aria-label="$t('guest.talk.controlsLabel')"
          class="inline-flex items-center gap-1.5 p-1.5 rounded-full bg-mnema-elevated border border-mnema-border shadow-lg"
          data-testid="guest-talk-toolbar-mobile"
        >
          <button
            v-if="canSpeak"
            type="button"
            :aria-pressed="muted ? 'true' : 'false'"
            :aria-label="muted ? $t('guest.talk.unmute') : $t('guest.talk.mute')"
            :class="['w-11 h-11 rounded-full inline-flex items-center justify-center', muted ? 'bg-mnema-danger/15 text-mnema-danger' : 'bg-mnema-surface text-mnema-text']"
            data-testid="guest-mute-button-mobile"
            @click="emit('toggleMute')"
          >
            <MicOff v-if="muted" class="w-5 h-5" aria-hidden="true" />
            <Mic v-else class="w-5 h-5" aria-hidden="true" />
          </button>
          <button
            type="button"
            :aria-pressed="deafened ? 'true' : 'false'"
            :aria-label="deafened ? $t('guest.talk.undeafen') : $t('guest.talk.deafen')"
            :class="['w-11 h-11 rounded-full inline-flex items-center justify-center', deafened ? 'bg-mnema-danger/15 text-mnema-danger' : 'bg-mnema-surface text-mnema-text']"
            data-testid="guest-deafen-button-mobile"
            @click="emit('toggleDeafen')"
          >
            <HeadphoneOff v-if="deafened" class="w-5 h-5" aria-hidden="true" />
            <Headphones v-else class="w-5 h-5" aria-hidden="true" />
          </button>
          <span aria-hidden="true" class="w-px h-6 bg-mnema-border mx-0.5" />
          <button
            type="button"
            class="h-11 px-4 rounded-full bg-mnema-danger text-mnema-accent-ink text-sm font-semibold inline-flex items-center gap-2"
            data-testid="guest-leave-button-mobile"
            @click="emit('leave')"
          >
            <PhoneOff class="w-4.5 h-4.5" aria-hidden="true" />
            <span>{{ $t('guest.talk.leave') }}</span>
          </button>
        </div>
      </div>
    </main>
  </div>
</template>
