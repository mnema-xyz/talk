<script setup lang="ts">
// A voice message in a message: play, the loudness bars (one slider), time and
// speed. The text of it goes into the default slot, below. The members' page and
// the guests' page both use it: its words come from the app's own `$t`.
import { computed, getCurrentInstance, ref, watch } from 'vue'
import type { PropType } from 'vue'
import { FileX, LoaderCircle, Pause, Play, RotateCw } from '@lucide/vue'
import { useKeepFocus } from '../composables/useKeepFocus'
import { useVoicePlayer } from '../composables/useVoicePlayer'
import { formatClock } from '../lib/clock'
import type { MediaAttachment } from '../../types/domain'
import { spokenLength, type VoiceFile } from '../lib/voiceMessage'

const STEP_SECONDS = 5

const props = defineProps({
  attachment: { type: Object as PropType<Pick<MediaAttachment, 'url' | 'is_deleted'>>, required: true },
  voice: { type: Object as PropType<VoiceFile>, required: true },
  // The Talk the reader is in, or '' outside one.
  talk: { type: String, default: '' }
})

const { status, position, duration, speed, toggle, seek, release, nextSpeed } = useVoicePlayer(() => props.attachment.url, () => props.voice.seconds, () => props.talk)

const { $t: say, $i18nLocale: language } = getCurrentInstance()!.appContext.config.globalProperties

// Deleted while it plays: it falls silent and lets go of the file.
watch(() => props.attachment.is_deleted, deleted => { if (deleted) release() })

const gone = computed(() => props.attachment.is_deleted || status.value === 'gone')
const busy = computed(() => status.value === 'loading')
const running = computed(() => status.value === 'playing' || status.value === 'loading')
const played = computed(() => Math.round(position.value / duration.value * props.voice.bars.length))
// The length at rest, the place once it was started or jumped into.
const clock = computed(() => formatClock(status.value === 'playing' || position.value > 0 ? position.value : duration.value))
const length = (seconds: number) => spokenLength(seconds, say)
const spoken = computed(() => say('voiceMessage.positionText', { current: length(position.value), total: length(duration.value) }))
const rate = computed(() => new Intl.NumberFormat(language.value).format(speed.value))

// What had the focus may vanish under the reader (the file is removed, "try
// again" goes): the message keeps it.
const root = ref<HTMLElement | null>(null)
useKeepFocus(root, () => `${gone.value}|${status.value === 'failed'}`)

function onKey(e: KeyboardEvent) {
  if (e.altKey || e.ctrlKey || e.metaKey) return
  const to: Record<string, number> = {
    ArrowLeft: position.value - STEP_SECONDS,
    ArrowDown: position.value - STEP_SECONDS,
    ArrowRight: position.value + STEP_SECONDS,
    ArrowUp: position.value + STEP_SECONDS,
    PageDown: position.value - STEP_SECONDS,
    PageUp: position.value + STEP_SECONDS,
    Home: 0,
    End: duration.value
  }
  const next = to[e.key]
  if (next === undefined) return
  e.preventDefault()
  seek(next)
}

const onInput = (e: Event) => seek(Number((e.target as HTMLInputElement).value))
</script>

<template>
  <div
    ref="root"
    tabindex="-1"
    class="focus-ring focus:outline-hidden @container w-full max-w-80 rounded-xl border border-mnema-border bg-mnema-raised py-2.5 pl-2.5 pr-3"
    role="group"
    :aria-label="$t('voiceMessage.label', { length: length(duration) })"
    data-voice-message
  >
    <!-- Too narrow for one line (a small phone, large text): the bars go above and get the whole width. -->
    <div v-if="!gone" class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
      <button
        type="button"
        class="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-mnema-accent text-mnema-accent-ink hover:bg-mnema-accent-hover focus:outline-hidden focus-visible:ring-2 focus-visible:ring-mnema-text"
        :aria-label="running ? $t('voiceMessage.pause') : $t('voiceMessage.play')"
        :aria-busy="busy || undefined"
        data-voice-play
        @click="toggle"
      >
        <LoaderCircle v-if="busy" class="h-5 w-5 motion-safe:animate-spin" aria-hidden="true" />
        <Pause v-else-if="running" class="h-5 w-5" aria-hidden="true" />
        <Play v-else class="h-5 w-5" aria-hidden="true" />
      </button>
      <div class="relative min-w-0 flex-1 rounded-sm has-focus-visible:ring-2 has-focus-visible:ring-mnema-accent @max-[17rem]:-order-1 @max-[17rem]:basis-full">
        <div class="flex h-8 items-center justify-between overflow-hidden" aria-hidden="true">
          <span
            v-for="(height, i) in voice.bars"
            :key="i"
            :class="['w-[3px] shrink-0 rounded-sm', i < played ? 'bg-mnema-accent' : 'bg-mnema-tertiary/70']"
            :style="{ height: `${height}px` }"
            :data-played="i < played || undefined"
          />
        </div>
        <!-- The one slider: unseen, over the bars. Its thumb is a hair wide, so a tap lands where it was made. -->
        <input
          type="range"
          min="0"
          :max="duration"
          step="any"
          :value="position"
          class="absolute inset-0 m-0 h-full! w-full touch-pan-y opacity-0 [&::-moz-range-thumb]:w-px! [&::-webkit-slider-thumb]:w-px!"
          :aria-label="$t('voiceMessage.position')"
          :aria-valuetext="spoken"
          @input="onInput"
          @keydown="onKey"
        >
      </div>
      <span class="font-mono text-[0.8125rem] tabular-nums text-mnema-muted" data-voice-time>{{ clock }}</span>
      <button
        type="button"
        class="h-9 min-w-10 @max-[17rem]:ml-auto rounded-lg border border-mnema-border bg-mnema-surface px-1 font-mono text-[0.8125rem] text-mnema-text hover:bg-mnema-hover focus:outline-hidden focus-visible:ring-2 focus-visible:ring-mnema-accent"
        :aria-label="$t('voiceMessage.speed', { rate })"
        data-voice-speed
        @click="nextSpeed"
      >{{ rate }}×</button>
    </div>
    <!-- Always there, so that a screen reader hears what appears in it. -->
    <div role="status">
      <p v-if="gone" class="flex items-center gap-2 py-1 text-sm text-mnema-muted">
        <FileX class="h-4 w-4 shrink-0 text-mnema-tertiary" aria-hidden="true" />
        <span class="min-w-0 wrap-break-word hyphens-auto">{{ $t('voiceMessage.gone') }}</span>
      </p>
      <p v-else-if="status === 'failed'" class="mt-2 wrap-break-word hyphens-auto text-sm text-mnema-muted">{{ $t('voiceMessage.failed') }}</p>
    </div>
    <!-- A deleted file (marked or 404/410) stands alone without play or retry. -->
    <button
      v-if="!gone && status === 'failed'"
      type="button"
      class="mt-1 flex max-w-full items-center gap-1.5 rounded-sm py-1 text-left text-sm text-mnema-accent hover:underline focus:outline-hidden focus-visible:ring-2 focus-visible:ring-mnema-accent"
      data-voice-retry
      @click="toggle"
    >
      <RotateCw class="h-4 w-4 shrink-0" aria-hidden="true" /><span class="min-w-0 wrap-break-word hyphens-auto">{{ $t('media.retry') }}</span>
    </button>
    <slot :gone="gone" />
  </div>
</template>
