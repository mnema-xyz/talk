<script lang="ts">
import { defineAsyncComponent, shallowRef } from 'vue'

// The player of voice messages is loaded when a message has one. If it cannot be
// loaded (a new release meanwhile), the files stay links.
const playerFailed = shallowRef(false)
const GuestVoiceMessage = defineAsyncComponent({
  loader: () => import('./GuestVoiceMessage.vue'),
  onError: (_error, _retry, fail) => {
    playerFailed.value = true
    fail()
  }
})
</script>

<script setup lang="ts">
import { computed } from 'vue'
import { CornerUpLeft, FileText, Pencil, Smile, Trash2 } from '@lucide/vue'
import type { GuestchatMessage } from '../../types/rest'
import GuestMark from '../../shared/components/GuestMark.vue'
import GuestAvatar from './GuestAvatar.vue'
import GuestMessageText from './GuestMessageText.vue'
import { guestLocale } from '../lib/guestI18n'
import { formatGuestTimestamp, isImageMime, memberToneIndex } from '../lib/guestText'
import { voiceFile, type VoiceFile } from '../../shared/lib/voiceMessage'

const QUICK_REACTIONS = ['👍', '❤️', '😂', '🔥', '🎉', '🚀'] as const

const props = defineProps<{
  message: GuestchatMessage
  isOwn: boolean
  canWrite: boolean
  canReact: boolean
}>()

const emit = defineEmits<{
  reply: [message: GuestchatMessage]
  edit: [id: string, text: string]
  delete: [id: string]
  react: [id: string, emoji: string]
}>()

const editing = shallowRef(false)
const editDraft = shallowRef('')
const confirmingDelete = shallowRef(false)
const pickerOpen = shallowRef(false)

const timestamp = computed(() => formatGuestTimestamp(props.message.created_at, guestLocale.value))
const nameToneClass = computed(() =>
  props.message.author.is_guest ? 'text-mnema-text' : `guest-name-tone-${memberToneIndex(props.message.author.id)}`
)

// Files that are voice messages get the player instead of the link.
const voices = computed(() => new Map<string, VoiceFile>(props.message.files.flatMap(file => {
  const voice = isImageMime(file.mime_type) || file.mime_type.startsWith('video/') ? null : voiceFile(file)
  return voice && !playerFailed.value ? [[file.id, voice] as const] : []
})))

function startEdit(): void {
  editDraft.value = props.message.text
  confirmingDelete.value = false
  pickerOpen.value = false
  editing.value = true
}

function saveEdit(): void {
  const next = editDraft.value.trim()
  if (!next) return
  editing.value = false
  if (next !== props.message.text) emit('edit', props.message.id, next)
}

function pickReaction(emoji: string): void {
  pickerOpen.value = false
  emit('react', props.message.id, emoji)
}

function confirmDelete(): void {
  confirmingDelete.value = false
  emit('delete', props.message.id)
}
</script>

<template>
  <div
    :class="['group relative rounded-lg px-2 py-1.5 -mx-2 hover:bg-mnema-hover/50 transition-colors motion-reduce:transition-none', message.for_you ? 'msg-mentions-me' : '']"
    :data-guest-msg-id="message.id"
    tabindex="-1"
  >
    <!-- Quoted reply -->
    <div
      v-if="message.quote"
      class="flex items-center gap-1.5 mb-1 pl-12 text-xs text-mnema-tertiary min-w-0"
      data-testid="guest-msg-quote"
    >
      <CornerUpLeft class="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span class="font-medium text-mnema-muted truncate max-w-32">{{ message.quote.author.name }}</span>
      <GuestMark v-if="message.quote.author.is_guest" :size="12" />
      <span class="truncate min-w-0">{{ message.quote.text }}</span>
    </div>

    <div class="flex items-start gap-3">
      <GuestAvatar
        :id="message.author.id"
        :name="message.author.name"
        :avatar-url="message.author.avatar_url ?? ''"
        :is-guest="message.author.is_guest"
        size="md"
      />

      <div class="min-w-0 flex-1">
        <div class="flex items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.9375rem] leading-5 min-w-0">
            <span :class="['font-semibold truncate max-w-48', nameToneClass]">{{ message.author.name }}</span>
            <GuestMark v-if="message.author.is_guest" :size="14" />
            <span
              v-if="message.author.is_bot"
              class="rounded-sm bg-mnema-accent-subtle border border-mnema-mint/30 px-1.5 py-0.2 text-[0.6875rem] font-semibold text-mnema-mint"
            >{{ $t('guest.bot') }}</span>
            <time class="text-xs text-mnema-tertiary">{{ timestamp }}</time>
            <span v-if="message.is_edited" class="text-xs text-mnema-tertiary">{{ $t('guest.chat.edited') }}</span>
          </div>

          <!-- Compact hover / focus message actions -->
          <div
            v-if="!editing && (canReact || canWrite || isOwn)"
            class="absolute right-1 -top-3 z-10 flex items-center gap-0.5 rounded-lg border border-mnema-border bg-mnema-elevated p-0.5 shadow-lg opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto transition-opacity motion-reduce:transition-none"
          >
            <button
              v-if="canReact"
              type="button"
              class="btn btn-icon btn-sm"
              :aria-label="$t('guest.chat.react')"
              :aria-expanded="pickerOpen ? 'true' : 'false'"
              data-testid="guest-msg-react"
              @click="pickerOpen = !pickerOpen"
            >
              <Smile class="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              v-if="canWrite"
              type="button"
              class="btn btn-icon btn-sm"
              :aria-label="$t('guest.chat.reply')"
              data-testid="guest-msg-reply"
              @click="emit('reply', message)"
            >
              <CornerUpLeft class="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              v-if="isOwn && canWrite"
              type="button"
              class="btn btn-icon btn-sm"
              :aria-label="$t('guest.chat.edit')"
              data-testid="guest-msg-edit"
              @click="startEdit"
            >
              <Pencil class="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              v-if="isOwn"
              type="button"
              class="btn btn-icon btn-sm btn-danger-ghost"
              :aria-label="$t('guest.chat.delete')"
              data-testid="guest-msg-delete"
              @click="confirmingDelete = !confirmingDelete"
            >
              <Trash2 class="w-4 h-4" aria-hidden="true" />
            </button>

            <div
              v-if="pickerOpen && canReact"
              class="absolute right-0 bottom-full mb-1 z-20 flex items-center gap-1 rounded-lg border border-mnema-border bg-mnema-elevated p-1 shadow-lg"
              data-testid="guest-reaction-picker"
              @keydown.escape.prevent="pickerOpen = false"
            >
              <button
                v-for="emoji in QUICK_REACTIONS"
                :key="emoji"
                type="button"
                class="w-7 h-7 rounded-md hover:bg-mnema-hover flex items-center justify-center text-base"
                :aria-label="emoji"
                @click="pickReaction(emoji)"
              >{{ emoji }}</button>
            </div>
          </div>
        </div>

        <!-- Inline edit form -->
        <form v-if="editing" class="mt-1.5 flex flex-col gap-2" @submit.prevent="saveEdit">
          <input
            v-model="editDraft"
            type="text"
            maxlength="4000"
            :aria-label="$t('guest.chat.editLabel')"
            class="w-full rounded-md border border-mnema-border-field bg-mnema-canvas px-3 py-1.5 text-sm text-mnema-text"
            data-testid="guest-edit-input"
            @keydown.escape.prevent="editing = false"
          />
          <div class="flex items-center gap-2">
            <button type="submit" class="btn btn-primary btn-sm" data-testid="guest-edit-save">{{ $t('guest.chat.saveEdit') }}</button>
            <button type="button" class="btn btn-ghost btn-sm" data-testid="guest-edit-cancel" @click="editing = false">{{ $t('guest.chat.cancelEdit') }}</button>
          </div>
        </form>

        <!-- Message body -->
        <div v-else class="text-[0.9375rem] leading-snug text-mnema-text mt-0.5">
          <GuestMessageText :text="message.text" />
        </div>

        <!-- Read-only attachments from members -->
        <div v-if="message.files.length > 0" class="mt-2 flex flex-wrap gap-2">
          <template v-for="file in message.files" :key="file.id">
            <GuestVoiceMessage v-if="voices.has(file.id)" :file="file" :voice="voices.get(file.id)!" />
            <a
              v-else-if="isImageMime(file.mime_type)"
              :href="file.url"
              target="_blank"
              rel="noopener noreferrer"
              class="block rounded-lg overflow-hidden border border-mnema-border max-w-64"
            >
              <img :src="file.url" :alt="file.name" class="max-h-56 w-auto object-contain bg-mnema-surface" loading="lazy" />
            </a>
            <a
              v-else
              :href="file.url"
              target="_blank"
              rel="noopener noreferrer"
              :aria-label="$t('guest.chat.downloadFile', { name: file.name })"
              class="inline-flex items-center gap-2 rounded-lg border border-mnema-border bg-mnema-surface px-3 py-2 text-xs text-mnema-text hover:bg-mnema-hover max-w-full"
            >
              <FileText class="w-4 h-4 text-mnema-muted shrink-0" aria-hidden="true" />
              <span class="truncate">{{ file.name }}</span>
            </a>
          </template>
        </div>

        <!-- Reactions -->
        <div v-if="message.reactions.length > 0" class="mt-1.5 flex flex-wrap gap-1.5">
          <button
            v-for="r in message.reactions"
            :key="r.emoji"
            type="button"
            :disabled="!canReact"
            :aria-pressed="r.mine ? 'true' : 'false'"
            :aria-label="$t('guest.chat.reactionLabel', { emoji: r.emoji, count: r.count })"
            :class="[
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors motion-reduce:transition-none',
              r.mine
                ? 'border-mnema-accent/50 bg-mnema-accent-subtle text-mnema-mint font-semibold'
                : 'border-mnema-border bg-mnema-surface text-mnema-muted hover:border-mnema-border-strong'
            ]"
            data-testid="guest-reaction-pill"
            @click="emit('react', message.id, r.emoji)"
          >
            <span aria-hidden="true">{{ r.emoji }}</span>
            <span>{{ r.count }}</span>
          </button>
        </div>

        <!-- Inline delete confirmation -->
        <div
          v-if="confirmingDelete"
          role="group"
          class="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-mnema-danger/35 bg-mnema-danger/10 px-2.5 py-1.5 text-xs"
          data-testid="guest-delete-confirm"
        >
          <span class="text-mnema-text">{{ $t('guest.chat.deleteConfirm') }}</span>
          <button type="button" class="btn btn-danger-solid btn-sm" data-testid="guest-delete-yes" @click="confirmDelete">{{ $t('guest.chat.deleteYes') }}</button>
          <button type="button" class="btn btn-ghost btn-sm" @click="confirmingDelete = false">{{ $t('guest.chat.cancelEdit') }}</button>
        </div>
      </div>
    </div>
  </div>
</template>
