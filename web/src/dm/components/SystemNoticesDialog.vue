<script setup lang="ts">
// What the system told the member, the latest first. Reading is all there is:
// a notice cannot be answered, edited, deleted or blocked by anybody. Opening
// the list, and seeing a new notice arrive in it, marks it as read.
import { computed, watch } from 'vue'
import type { SysnoticeNotice } from '../../types/rest'
import { useChatStore } from '../../stores/chat'
import { useSystemNoticesStore } from '../../stores/systemNotices'
import { noticeText } from '../lib/systemNotice'
import { useToastStore } from '../../stores/toast'
import { locale, t } from '../../i18n'
import BaseDialog from '../../shared/components/BaseDialog.vue'

const emit = defineEmits<{ close: [] }>()
const notices = useSystemNoticesStore()
const chat = useChatStore()
const toasts = useToastStore()
watch(() => notices.unread, unread => { if (unread > 0) void notices.markRead() }, { immediate: true })

// Beside such a notice: who alone can have done it, and that it is about two numbers, not about what somebody wrote.
const hasLooks = computed(() => notices.items.some(notice => notice.kind === 'activity_viewed'))

/** The card a notice is about, while its message is there: asked again, as it may have gone since the list was read. */
async function open(notice: SysnoticeNotice) {
  await notices.load()
  // Not in the newest list any more (or it could not be read): what was shown counts.
  const now = notices.items.find(item => item.id === notice.id) ?? notice
  if (!now.channel_id || !now.message_id) return toasts.info(t('chat.messageNotFound'))
  emit('close')
  chat.goToMessage({ id: now.message_id, channel_id: now.channel_id })
}

const at = (time: string) => new Date(time).toLocaleString(locale.value, { dateStyle: 'medium', timeStyle: 'short' })
</script>

<template>
  <BaseDialog :title="$t('systemNotices.title')" :subtitle="$t('systemNotices.intro')" sheet @close="emit('close')">
    <p v-if="hasLooks" class="px-5 pt-4 text-xs text-mnema-tertiary" data-testid="system-notices-owner-only">{{ $t('systemNotices.ownerOnly') }} {{ $t('systemNotices.numbersOnly') }}</p>
    <ul class="min-h-0 space-y-2 overflow-y-auto p-5" data-testid="system-notices" :aria-label="$t('systemNotices.title')">
      <li v-for="notice in notices.items" :key="notice.id" class="rounded-lg border border-mnema-hairline bg-mnema-raised/60 p-3" data-testid="system-notice">
        <p class="break-words text-sm text-mnema-text">{{ noticeText(notice) }}</p>
        <time :datetime="notice.last_at" class="mt-1 block text-xs text-mnema-tertiary">{{ notice.count > 1 ? $t('systemNotices.lastAt', { time: at(notice.last_at) }) : at(notice.last_at) }}</time>
        <button v-if="notice.message_id && notice.channel_id" type="button" class="btn btn-ghost btn-sm -ml-2 mt-1 max-md:min-h-11" data-testid="system-notice-open" @click="open(notice)">{{ $t('viewer.jumpToMessage') }}</button>
      </li>
    </ul>
  </BaseDialog>
</template>
