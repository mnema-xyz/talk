<script setup lang="ts">
import type { PropType } from 'vue'
import type { ChatEmbed } from '../../types/rest'
// Rich cards of a webhook message. Text is rendered like any message
// (Markdown, sanitized); pictures are never loaded from their host, they show
// as links the reader chooses to open.
import { ExternalLink } from '@lucide/vue'
import { locale } from '../../i18n'
import { dateTime } from '../../shared/lib/time'
import { hrefHost, needsConfirm, safeHref } from '../../shared/lib/markdown/link'
import { openConfirmedUrl } from '../../shared/lib/markdownActions'
import MarkdownContent from '../../shared/components/MarkdownContent.vue'
import TalkInviteCard from './TalkInviteCard.vue'
import CallMissedNote from '../../dm/components/CallMissedNote.vue'

defineProps({
  embeds: { type: Array as PropType<ChatEmbed[]>, default: () => [] },
  /** Who wrote the message, for Talk invitations. */
  author: { type: String, default: '' },
  authorId: { type: String, default: '' },
  /** The conversation the message is in, for a missed call's "Call back". */
  channelId: { type: String, default: '' }
})

function accent(color: number): string {
  return `#${color.toString(16).padStart(6, '0')}`
}

function host(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').replace(/[\p{Cc}\p{Cf}]/gu, '')
  } catch {
    return url
  }
}

/** The URL when the Markdown link policy allows it (http(s) with a plain authority), else null: shown as text, not linked. */
function safe(url: string | undefined): string | null {
  const href = url ? safeHref(url) : null
  return href?.toLowerCase().startsWith('mailto:') ? null : href
}

/** Opens an embed link like a Markdown link: straight when the label names the host, after a confirmation otherwise. */
function open(event: Event, label: string, href: string): void {
  if (!needsConfirm(label, href)) return
  event.preventDefault()
  void openConfirmedUrl(href, hrefHost(href))
}

function when(timestamp: string): string {
  return dateTime(timestamp, locale.value)
}
</script>

<template>
  <div v-if="embeds.length" class="mt-2 space-y-2" data-testid="embeds">
    <template v-for="(embed, i) in embeds" :key="i">
    <TalkInviteCard v-if="embed.talk_id" :talk-id="embed.talk_id" :title="embed.title ?? ''" :from="author" />
    <CallMissedNote v-else-if="embed.call === 'missed'" :from="author" :from-id="authorId" :conversation-id="channelId" />
    <article
      v-else
      data-testid="embed"
      class="max-w-lg rounded-lg border border-mnema-border border-l-4 bg-mnema-elevated/70 p-3 text-left select-text"
      :style="embed.color === undefined ? undefined : { borderLeftColor: accent(embed.color) }"
    >
      <p v-if="embed.author" class="mb-1 text-xs font-medium text-mnema-muted" data-testid="embed-author">
        <a v-if="safe(embed.author.url)" :href="safe(embed.author.url)!" target="_blank" rel="noopener noreferrer nofollow" class="hover:underline" @click="open($event, embed.author.name, safe(embed.author.url)!)" @auxclick="open($event, embed.author.name, safe(embed.author.url)!)">{{ embed.author.name }}</a>
        <template v-else>{{ embed.author.name }}</template>
      </p>
      <h4 v-if="embed.title" class="font-semibold text-sm text-mnema-text" data-testid="embed-title">
        <a v-if="safe(embed.url)" :href="safe(embed.url)!" target="_blank" rel="noopener noreferrer nofollow" class="text-mnema-accent hover:underline" @click="open($event, embed.title, safe(embed.url)!)" @auxclick="open($event, embed.title, safe(embed.url)!)">{{ embed.title }}</a>
        <template v-else>{{ embed.title }}</template>
      </h4>
      <MarkdownContent v-if="embed.description" :content="embed.description" class="mt-1 text-sm" />
      <dl v-if="embed.fields?.length" class="mt-2 grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-3">
        <div v-for="(field, j) in embed.fields" :key="j" :class="field.inline ? '' : 'sm:col-span-3'" data-testid="embed-field">
          <dt class="text-xs font-semibold text-mnema-muted">{{ field.name }}</dt>
          <dd class="text-sm text-mnema-text whitespace-pre-wrap wrap-break-word">{{ field.value }}</dd>
        </div>
      </dl>
      <ul v-if="embed.image || embed.thumbnail" class="mt-2 space-y-1 text-xs">
        <li v-if="embed.image">
          <a v-if="safe(embed.image.url)" :href="safe(embed.image.url)!" target="_blank" rel="noopener noreferrer nofollow" class="inline-flex items-center gap-1 text-mnema-accent hover:underline" data-testid="embed-image" @click="open($event, $t('chat.embedImage'), safe(embed.image.url)!)" @auxclick="open($event, $t('chat.embedImage'), safe(embed.image.url)!)">
            <ExternalLink class="w-3 h-3" aria-hidden="true" />{{ $t('chat.embedImage') }} ({{ host(embed.image.url) }})
          </a>
          <span v-else class="inline-flex items-center gap-1 text-mnema-muted" data-testid="embed-image">{{ $t('chat.embedImage') }} ({{ host(embed.image.url) }})</span>
        </li>
        <li v-if="embed.thumbnail">
          <a v-if="safe(embed.thumbnail.url)" :href="safe(embed.thumbnail.url)!" target="_blank" rel="noopener noreferrer nofollow" class="inline-flex items-center gap-1 text-mnema-accent hover:underline" data-testid="embed-thumbnail" @click="open($event, $t('chat.embedThumbnail'), safe(embed.thumbnail.url)!)" @auxclick="open($event, $t('chat.embedThumbnail'), safe(embed.thumbnail.url)!)">
            <ExternalLink class="w-3 h-3" aria-hidden="true" />{{ $t('chat.embedThumbnail') }} ({{ host(embed.thumbnail.url) }})
          </a>
          <span v-else class="inline-flex items-center gap-1 text-mnema-muted" data-testid="embed-thumbnail">{{ $t('chat.embedThumbnail') }} ({{ host(embed.thumbnail.url) }})</span>
        </li>
      </ul>
      <p v-if="embed.footer || embed.timestamp" class="mt-2 text-xs text-mnema-tertiary" data-testid="embed-footer">
        <span v-if="embed.footer">{{ embed.footer.text }}</span>
        <span v-if="embed.footer && embed.timestamp" aria-hidden="true"> · </span>
        <time v-if="embed.timestamp" :datetime="embed.timestamp">{{ when(embed.timestamp) }}</time>
      </p>
    </article>
    </template>
  </div>
</template>
