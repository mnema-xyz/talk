<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { LogOut, MessagesSquare, Smile } from '@lucide/vue'
import type { GuestMe, GuestchatMessage } from '../../types/rest'
import type { GuestLiveStatus } from '../lib/guestLive'
import { guestLocale } from '../lib/guestI18n'
import { formatGuestTimestamp, isImageMime, memberToneIndex } from '../lib/guestText'
import GuestMark from '../../shared/components/GuestMark.vue'
import GuestAvatar from './GuestAvatar.vue'
import GuestMessageText from './GuestMessageText.vue'
import GuestMessageRow from './GuestMessageRow.vue'
import GuestComposer from './GuestComposer.vue'

const QUICK_REACTIONS = ['👍', '❤️', '😂', '🔥', '🎉', '🚀'] as const

const props = defineProps<{
  me: GuestMe
  messages: readonly GuestchatMessage[]
  canWrite: boolean
  canReact: boolean
  locked: boolean
  hasMore: boolean
  loadingOlder: boolean
  sending: boolean
  replyTo: GuestchatMessage | null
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
}>()

const rootPickerOpen = shallowRef(false)

const rootPost = computed(() =>
  props.messages.find(m => m.id === props.me.post_id) ?? props.messages[0] ?? null
)

const replies = computed(() => {
  const rootId = rootPost.value?.id
  return rootId ? props.messages.filter(m => m.id !== rootId) : []
})

const rootTimestamp = computed(() =>
  rootPost.value ? formatGuestTimestamp(rootPost.value.created_at, guestLocale.value) : ''
)

const rootNameClass = computed(() => {
  const author = rootPost.value?.author
  if (!author || author.is_guest) return 'text-mnema-text'
  return `guest-name-tone-${memberToneIndex(author.id)}`
})

function pickRootReaction(emoji: string): void {
  rootPickerOpen.value = false
  if (rootPost.value) emit('react', rootPost.value.id, emoji)
}
</script>

<template>
  <div class="h-full w-full flex flex-col max-w-3xl mx-auto md:border-x md:border-mnema-hairline" data-testid="guest-forum-view">
    <header class="h-14 shrink-0 flex items-center gap-2.5 px-4 border-b border-mnema-hairline">
      <MessagesSquare class="w-5 h-5 text-mnema-accent shrink-0" aria-hidden="true" />
      <h1 v-full-text class="text-[1.0625rem] font-semibold text-mnema-text truncate flex-1 min-w-0">
        {{ $t('guest.chat.forumHeader') }}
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

    <section
      :aria-label="$t('guest.chat.forumRegionLabel')"
      class="flex-1 min-h-0 overflow-y-auto px-4 py-4 flex flex-col gap-4"
    >
      <!-- Root forum post card -->
      <article
        v-if="rootPost"
        tabindex="-1"
        class="group border border-mnema-border rounded-xl bg-mnema-surface p-4 space-y-2.5"
        data-testid="guest-forum-post"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2.5 min-w-0">
            <GuestAvatar
              :id="rootPost.author.id"
              :name="rootPost.author.name"
              :avatar-url="rootPost.author.avatar_url ?? ''"
              :is-guest="rootPost.author.is_guest"
              size="sm"
            />
            <span :class="['text-sm font-semibold truncate', rootNameClass]">{{ rootPost.author.name }}</span>
            <GuestMark v-if="rootPost.author.is_guest" :size="14" />
            <time class="text-xs text-mnema-tertiary shrink-0">{{ rootTimestamp }}</time>
          </div>
          <div v-if="canReact" class="relative shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity motion-reduce:transition-none">
            <button
              type="button"
              class="btn btn-icon btn-sm"
              :aria-label="$t('guest.chat.react')"
              :aria-expanded="rootPickerOpen ? 'true' : 'false'"
              data-testid="guest-forum-react"
              @click="rootPickerOpen = !rootPickerOpen"
            >
              <Smile class="w-4 h-4" aria-hidden="true" />
            </button>
            <div
              v-if="rootPickerOpen"
              class="absolute right-0 top-full mt-1 z-20 flex items-center gap-1 rounded-lg border border-mnema-border bg-mnema-elevated p-1 shadow-lg"
            >
              <button
                v-for="emoji in QUICK_REACTIONS"
                :key="emoji"
                type="button"
                class="w-7 h-7 rounded-md hover:bg-mnema-hover flex items-center justify-center text-base"
                :aria-label="emoji"
                @click="pickRootReaction(emoji)"
              >{{ emoji }}</button>
            </div>
          </div>
        </div>

        <h2 class="text-lg font-bold leading-snug text-mnema-text wrap-break-word" data-testid="guest-forum-title">
          {{ me.place.title || me.place.name }}
        </h2>

        <div class="text-[0.9375rem] leading-relaxed text-mnema-body-ink">
          <GuestMessageText :text="rootPost.text" />
        </div>

        <div v-if="rootPost.files.length > 0" class="flex flex-wrap gap-2 pt-1">
          <template v-for="file in rootPost.files" :key="file.id">
            <a
              v-if="isImageMime(file.mime_type)"
              :href="file.url"
              target="_blank"
              rel="noopener noreferrer"
              class="block rounded-lg overflow-hidden border border-mnema-border max-w-64"
            >
              <img :src="file.url" :alt="file.name" class="max-h-56 w-auto object-contain" loading="lazy" />
            </a>
            <a
              v-else
              :href="file.url"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex items-center gap-1.5 rounded-md border border-mnema-border bg-mnema-raised px-2.5 py-1.5 text-xs text-mnema-text hover:bg-mnema-hover"
            >{{ file.name }}</a>
          </template>
        </div>

        <div v-if="rootPost.reactions.length > 0" class="flex flex-wrap gap-1.5 pt-1">
          <button
            v-for="r in rootPost.reactions"
            :key="r.emoji"
            type="button"
            :disabled="!canReact"
            :aria-pressed="r.mine ? 'true' : 'false'"
            :aria-label="$t('guest.chat.reactionLabel', { emoji: r.emoji, count: r.count })"
            :class="[
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs',
              r.mine
                ? 'border-mnema-accent/50 bg-mnema-accent-subtle text-mnema-mint font-semibold'
                : 'border-mnema-border bg-mnema-raised text-mnema-muted'
            ]"
            @click="emit('react', rootPost.id, r.emoji)"
          >
            <span aria-hidden="true">{{ r.emoji }}</span>
            <span>{{ r.count }}</span>
          </button>
        </div>
      </article>

      <!-- Replies count divider -->
      <div class="flex items-center gap-3 text-xs text-mnema-tertiary" data-testid="guest-forum-replies-count">
        <span class="flex-1 h-px bg-mnema-hairline" aria-hidden="true" />
        <span>{{ $t('guest.chat.repliesCount', { count: replies.length }) }}</span>
        <span class="flex-1 h-px bg-mnema-hairline" aria-hidden="true" />
      </div>

      <div v-if="hasMore" class="flex justify-center">
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          :disabled="loadingOlder"
          @click="emit('loadOlder')"
        >
          {{ loadingOlder ? $t('guest.chat.loadingOlder') : $t('guest.chat.loadOlder') }}
        </button>
      </div>

      <p v-if="replies.length === 0" class="text-center text-sm text-mnema-tertiary py-4">
        {{ $t('guest.chat.noReplies') }}
      </p>

      <GuestMessageRow
        v-for="msg in replies"
        :key="msg.id"
        :message="msg"
        :is-own="msg.author.id === me.id"
        :can-write="canWrite"
        :can-react="canReact"
        @reply="emit('reply', $event)"
        @edit="(id, text) => emit('edit', id, text)"
        @delete="emit('delete', $event)"
        @react="(id, emoji) => emit('react', id, emoji)"
      />

      <p
        v-if="errorMsg"
        role="alert"
        class="rounded-md border border-mnema-danger/35 bg-mnema-danger/10 px-3 py-2 text-xs text-mnema-danger"
      >
        {{ errorMsg }}
      </p>
    </section>

    <div class="shrink-0 px-3 pb-4 pt-2">
      <GuestComposer
        :placeholder="$t('guest.chat.placeholderPost')"
        :can-write="canWrite"
        :locked="locked"
        :sending="sending"
        :reply-to="replyTo"
        @send="(text, done) => emit('send', text, done)"
        @cancel-reply="emit('cancelReply')"
      />
    </div>
    </main>
  </div>
</template>
