<script setup lang="ts">
import { computed, nextTick, useTemplateRef, watch } from 'vue'
import type { GuestchatMessage } from '../../types/rest'
import { useStayAtEnd } from '../../shared/composables/useStayAtEnd'
import { t } from '../lib/guestI18n'
import GuestMessageRow from './GuestMessageRow.vue'

const props = withDefaults(defineProps<{
  messages: readonly GuestchatMessage[]
  ownUserId: string
  canWrite: boolean
  canReact: boolean
  hasMore: boolean
  loadingOlder: boolean
  showArrivalDivider?: boolean
  emptyKey?: string
  typingList: readonly string[]
  errorMsg: string
}>(), {
  showArrivalDivider: false,
  emptyKey: 'guest.chat.noMessages'
})

const emit = defineEmits<{
  loadOlder: []
  reply: [message: GuestchatMessage]
  edit: [id: string, text: string]
  delete: [id: string]
  react: [id: string, emoji: string]
}>()

const scroller = useTemplateRef<HTMLElement>('scroller')
// The messages stand in a box of their own inside the scrolling one.
useStayAtEnd(scroller, undefined, useTemplateRef<HTMLElement>('rows'))

const typingLabel = computed(() => {
  if (props.typingList.length === 0) return ''
  return t('guest.chat.typing', { count: props.typingList.length, name: props.typingList[0] ?? '' })
})

watch(() => props.messages.length, async (next, prev) => {
  if (prev !== undefined && next <= prev) return
  await nextTick()
  const el = scroller.value
  if (el) el.scrollTop = el.scrollHeight
}, { immediate: true })
</script>

<template>
  <div ref="scroller" class="flex-1 min-h-0 overflow-y-auto px-4 py-3.5 flex flex-col gap-3">
    <div v-if="hasMore" class="flex justify-center">
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        :disabled="loadingOlder"
        data-testid="guest-load-older"
        @click="emit('loadOlder')"
      >
        {{ loadingOlder ? $t('guest.chat.loadingOlder') : $t('guest.chat.loadOlder') }}
      </button>
    </div>

    <div ref="rows" :class="['flex flex-col gap-3', messages.length > 0 ? 'mt-auto' : 'flex-1']">
      <div
        v-if="showArrivalDivider"
        class="flex items-center gap-3 text-xs text-mnema-tertiary my-1"
        data-testid="guest-arrival-divider"
      >
        <span class="flex-1 h-px bg-mnema-hairline" aria-hidden="true" />
        <span>{{ $t('guest.chat.fromArrival') }}</span>
        <span class="flex-1 h-px bg-mnema-hairline" aria-hidden="true" />
      </div>

      <p v-if="messages.length === 0" class="my-auto text-center text-sm text-mnema-tertiary py-6">
        {{ $t(emptyKey) }}
      </p>

      <GuestMessageRow
        v-for="msg in messages"
        :key="msg.id"
        :message="msg"
        :is-own="msg.author.id === ownUserId"
        :can-write="canWrite"
        :can-react="canReact"
        @reply="emit('reply', $event)"
        @edit="(id, text) => emit('edit', id, text)"
        @delete="emit('delete', $event)"
        @react="(id, emoji) => emit('react', id, emoji)"
      />
    </div>

    <p v-if="typingLabel" role="status" aria-live="polite" class="text-xs text-mnema-tertiary px-1" data-testid="guest-typing">
      {{ typingLabel }}
    </p>

    <p
      v-if="errorMsg"
      role="alert"
      class="rounded-md border border-mnema-danger/35 bg-mnema-danger/10 px-3 py-2 text-xs text-mnema-danger"
      data-testid="guest-chat-error"
    >
      {{ errorMsg }}
    </p>
  </div>
</template>
