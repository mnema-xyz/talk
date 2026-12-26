<script setup lang="ts">
// The conversation with the system: always first in the list of direct
// messages, there only once the server told the member something. It is no
// conversation of members, so it has no menu, no star and nothing to close.
import { computed } from 'vue'
import { Info } from '@lucide/vue'
import { useSystemNoticesStore } from '../../stores/systemNotices'
import { noticeText } from '../lib/systemNotice'
import { t } from '../../i18n'
import Badge from '../../shared/components/Badge.vue'

const emit = defineEmits<{ open: [] }>()
const notices = useSystemNoticesStore()
const newest = computed(() => notices.items[0])
const line = computed(() => (newest.value ? noticeText(newest.value) : ''))
const label = computed(() => [
  t('systemNotices.name'), t('systemNotices.badge'), line.value,
  notices.unread > 0 ? t('dm.unreadCount', { n: notices.unread }) : ''
].filter(Boolean).join(', '))
</script>

<template>
  <button
    v-if="newest"
    type="button"
    data-testid="system-notices-row"
    :aria-label="label"
    :class="[
      'mb-px flex min-h-[46px] w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1 text-left transition-colors hover:bg-mnema-hover/70 focus:outline-hidden focus-ring max-md:min-h-14 motion-reduce:transition-none',
      notices.unread > 0 ? 'text-mnema-text' : 'text-mnema-muted hover:text-mnema-text'
    ]"
    @click="emit('open')"
  >
    <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-mnema-border bg-mnema-band text-mnema-accent" aria-hidden="true"><Info class="h-4 w-4" /></span>
    <span class="min-w-0 flex-1">
      <span class="flex items-baseline gap-1.5">
        <!-- No time here: name and mark must be readable in full, they say who is speaking. -->
        <span v-full-text :class="['truncate text-nav', notices.unread > 0 ? 'font-semibold' : '']">{{ $t('systemNotices.name') }}</span>
        <Badge variant="unread" class="shrink-0">{{ $t('systemNotices.badge') }}</Badge>
      </span>
      <span class="flex min-h-4 items-center gap-1.5">
        <span class="truncate text-xs text-mnema-tertiary">{{ line }}</span>
        <Badge v-if="notices.unread > 0" variant="mention" class="ml-auto" data-testid="system-notices-unread">{{ notices.unread }}</Badge>
      </span>
    </span>
  </button>
</template>
