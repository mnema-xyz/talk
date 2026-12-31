<script setup lang="ts">
import { Hash, LogOut } from '@lucide/vue'
import type { GuestMe, GuestchatMessage } from '../../types/rest'
import type { GuestLiveStatus } from '../lib/guestLive'
import GuestMessageFeed from './GuestMessageFeed.vue'
import GuestComposer from './GuestComposer.vue'

defineProps<{
  me: GuestMe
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
  leave: []
  loadOlder: []
  reply: [message: GuestchatMessage]
  cancelReply: []
  send: [text: string, done: (ok: boolean) => void]
  edit: [id: string, text: string]
  delete: [id: string]
  react: [id: string, emoji: string]
  typing: []
}>()
</script>

<template>
  <div class="h-full w-full flex flex-col max-w-3xl mx-auto md:border-x md:border-mnema-hairline" data-testid="guest-chat-view">
    <header class="h-14 shrink-0 flex items-center gap-2.5 px-4 border-b border-mnema-hairline">
      <Hash class="w-5 h-5 text-mnema-accent shrink-0" aria-hidden="true" />
      <h1 :title="me.place.name" class="text-[1.0625rem] font-semibold text-mnema-text truncate flex-1 min-w-0">
        {{ me.place.name }}
      </h1>
      <button
        type="button"
        class="btn btn-ghost btn-sm shrink-0"
        data-testid="guest-leave-button"
        @click="emit('leave')"
      >
        <LogOut class="w-4 h-4" aria-hidden="true" />
        <span>{{ $t('guest.chat.leave') }}</span>
      </button>
    </header>

    <main class="flex-1 min-h-0 flex flex-col">
      <slot name="membership" />

      <div
        v-if="liveStatus === 'reconnecting'"
        role="status"
        aria-live="polite"
        class="px-4 py-1.5 text-xs text-center bg-mnema-surface border-b border-mnema-hairline text-mnema-muted"
        data-testid="guest-reconnecting"
      >
        {{ $t('guest.chat.reconnecting') }}
      </div>

      <section :aria-label="$t('guest.chat.regionLabel')" class="flex-1 min-h-0 flex flex-col">
        <GuestMessageFeed
          :messages="messages"
          :own-user-id="me.id"
          :can-write="canWrite"
          :can-react="canReact"
          :has-more="hasMore"
          :loading-older="loadingOlder"
          :show-arrival-divider="true"
          :typing-list="typingList"
          :error-msg="errorMsg"
          @load-older="emit('loadOlder')"
          @reply="emit('reply', $event)"
          @edit="(id, text) => emit('edit', id, text)"
          @delete="emit('delete', $event)"
          @react="(id, emoji) => emit('react', id, emoji)"
        />
      </section>

      <div class="shrink-0 px-3 pb-4 pt-2">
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
    </main>
  </div>
</template>
