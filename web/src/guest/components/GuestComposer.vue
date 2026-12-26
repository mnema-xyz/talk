<script setup lang="ts">
import { shallowRef } from 'vue'
import { ArrowUp, X } from '@lucide/vue'
import type { GuestchatMessage } from '../../types/rest'
import GuestMark from '../../shared/components/GuestMark.vue'

const props = defineProps<{
  placeholder: string
  canWrite: boolean
  locked: boolean
  sending: boolean
  replyTo: GuestchatMessage | null
}>()

const emit = defineEmits<{
  send: [text: string, done: (ok: boolean) => void]
  cancelReply: []
  typing: []
}>()

const draft = shallowRef('')

function onSubmit(): void {
  const text = draft.value.trim()
  if (!text || props.sending || !props.canWrite) return
  emit('send', text, ok => {
    if (ok) draft.value = ''
  })
}

function onInput(event: Event): void {
  draft.value = (event.target as HTMLInputElement).value
  if (draft.value.trim()) emit('typing')
}
</script>

<template>
  <div class="w-full" data-testid="guest-composer">
    <div
      v-if="replyTo && canWrite"
      class="mb-2 flex items-center gap-2 rounded-lg border border-mnema-hairline bg-mnema-raised px-3 py-1.5 text-xs text-mnema-muted"
      data-testid="guest-reply-bar"
    >
      <span class="font-medium text-mnema-text shrink-0">{{ $t('guest.chat.replyingTo', { name: replyTo.author.name }) }}</span>
      <GuestMark v-if="replyTo.author.is_guest" :size="12" />
      <span class="truncate flex-1 min-w-0">{{ replyTo.text }}</span>
      <button
        type="button"
        class="btn btn-icon btn-sm shrink-0"
        :aria-label="$t('guest.chat.cancelReply')"
        data-testid="guest-reply-cancel"
        @click="emit('cancelReply')"
      >
        <X class="w-3.5 h-3.5" aria-hidden="true" />
      </button>
    </div>

    <form
      v-if="canWrite"
      class="flex items-center gap-2 h-12 px-1.5 pl-3.5 rounded-lg border border-mnema-border bg-mnema-elevated field-focus-within"
      @submit.prevent="onSubmit"
    >
      <input
        :value="draft"
        type="text"
        maxlength="4000"
        data-bare
        :aria-label="placeholder"
        :placeholder="placeholder"
        class="flex-1 min-w-0 h-full bg-transparent border-0 text-base text-mnema-text focus:outline-hidden"
        data-testid="guest-composer-input"
        @input="onInput"
      />
      <button
        type="submit"
        :disabled="sending || !draft.trim()"
        :aria-label="$t('guest.chat.send')"
        class="btn btn-icon shrink-0 text-mnema-muted hover:text-mnema-text"
        data-testid="guest-composer-send"
      >
        <ArrowUp class="w-4.5 h-4.5" aria-hidden="true" />
      </button>
    </form>

    <p
      v-else
      role="status"
      class="rounded-lg border border-mnema-hairline bg-mnema-raised px-3.5 py-2.5 text-sm text-mnema-muted text-center"
      data-testid="guest-readonly-notice"
    >
      {{ locked ? $t('guest.chat.postLocked') : $t('guest.chat.readOnly') }}
    </p>
  </div>
</template>
