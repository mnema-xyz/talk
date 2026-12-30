<script setup lang="ts">
// "Show text" under a voice message, and what comes of it. The text was written
// by a program: it is shown as plain text, never as Markdown, so nothing in it
// becomes a mention or a link.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { PropType } from 'vue'
import { AlignLeft, LoaderCircle, Trash2 } from '@lucide/vue'
import { t } from '../../i18n'
import { caughtErrorMessage } from '../../shared/lib/api'
import { confirm } from '../../shared/lib/confirm'
import { useKeepFocus } from '../../shared/composables/useKeepFocus'
import { useAuthStore } from '../../stores/auth'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useToastStore } from '../../stores/toast'
import { useVoiceTextStore } from '../../stores/voiceText'
import type { Message } from '../../types/domain'

const props = defineProps({
  mediaId: { type: String, required: true },
  message: { type: Object as PropType<Message>, required: true },
  // The file is removed: its text goes with it.
  gone: { type: Boolean, default: false }
})

const store = useVoiceTextStore()
const features = useServerFeaturesStore()
const auth = useAuthStore()
const entry = computed(() => store.entries.get(props.mediaId))
const offered = computed(() => !props.gone && (!!entry.value || features.has('messages.voice_text')))
const askable = computed(() => !entry.value || entry.value.state === 'later' || entry.value.state === 'refused')
const own = computed(() => props.message.user_id === auth.user?.id)
const sentence = computed(() => {
  const state = entry.value?.state
  if (state === 'refused') return entry.value?.text ?? ''
  return state === 'none' || state === 'later' || state === 'removed' ? t(`voiceMessage.text.${state}`) : ''
})

onBeforeUnmount(store.show(props.mediaId))
watch(() => props.gone, gone => { if (gone) store.drop(props.mediaId) }, { immediate: true })

// "Show text" and "remove" vanish when they have done their job.
const root = ref<HTMLElement | null>(null)
useKeepFocus(root, () => entry.value?.state)

const ask = () => store.ask(props.mediaId, props.message.id)

async function remove() {
  const sure = await confirm({
    title: t('voiceMessage.text.removeTitle'),
    body: t('voiceMessage.text.removeBody'),
    confirmLabel: t('voiceMessage.text.removeConfirm'),
    danger: true
  })
  if (!sure) return
  try {
    await store.remove(props.mediaId, props.message.id)
  } catch (error) {
    useToastStore().error(caughtErrorMessage(error, t('voiceMessage.text.removeFailed')))
  }
}

const BUTTON = 'focus-ring -mb-2 mt-1 flex min-h-11 max-w-full items-center gap-2 rounded-sm px-1.5 text-left text-sm font-medium text-mnema-mint hover:underline focus:outline-hidden'
</script>

<template>
  <div v-if="offered" ref="root" tabindex="-1" class="focus-ring rounded-sm focus:outline-hidden" data-voice-text>
    <!-- Always there, so that a screen reader hears what appears in it. -->
    <div role="status">
      <p v-if="entry?.state === 'waiting'" class="flex items-center gap-2.5 px-1.5 pb-1 pt-3 text-sm text-mnema-muted">
        <LoaderCircle class="h-4 w-4 shrink-0 text-mnema-accent motion-safe:animate-spin" aria-hidden="true" />
        <span class="min-w-0 wrap-break-word hyphens-auto">{{ $t('voiceMessage.text.waiting') }}</span>
      </p>
      <template v-else-if="entry?.state === 'done'">
        <div class="mt-2.5 h-px bg-mnema-hairline" />
        <p dir="auto" class="wrap-anywhere whitespace-pre-wrap px-1.5 pt-2.5 text-[0.9375rem] leading-[1.375rem] text-mnema-text" data-voice-words>{{ entry.text }}</p>
        <p class="wrap-break-word hyphens-auto px-1.5 pt-1.5 text-[0.8125rem] leading-[1.125rem] text-mnema-tertiary">{{ $t('voiceMessage.text.byProgram') }}</p>
      </template>
      <p v-else-if="sentence" class="wrap-break-word hyphens-auto px-1.5 pb-0.5 pt-2.5 text-sm text-mnema-muted">{{ sentence }}</p>
    </div>
    <button v-if="askable" type="button" :class="BUTTON" data-voice-text-show @click="ask">
      <AlignLeft class="h-4 w-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 wrap-break-word hyphens-auto">{{ $t('voiceMessage.text.show') }}</span>
    </button>
    <button v-else-if="own && entry?.state === 'done'" type="button" :class="BUTTON" data-voice-text-remove @click="remove">
      <Trash2 class="h-4 w-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 wrap-break-word hyphens-auto">{{ $t('voiceMessage.text.remove') }}</span>
    </button>
  </div>
</template>
