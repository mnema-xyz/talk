<script setup lang="ts">
// A finished recording before it is sent: listen, throw away, send. Nothing of
// it has left the device.
import { computed } from 'vue'
import type { PropType } from 'vue'
import { ArrowUp, LoaderCircle, Pause, Play, Trash2 } from '@lucide/vue'
import { formatClock } from '../../shared/lib/clock'
import { t } from '../../i18n'
import type { VoiceRecording } from '../composables/voiceRecordings'
import { recordingBars, sayLength, useRecordingPlayer } from '../composables/recordingPlayer'
import VoiceSeekBar from '../../shared/components/VoiceSeekBar.vue'

const props = defineProps({
  recording: { type: Object as PropType<VoiceRecording>, required: true },
  sending: { type: Boolean, default: false },
  // Why it cannot be sent right now, '' when it can: a timeout, a lost right.
  locked: { type: String, default: '' },
  // Slow mode: the line under the composer counts down.
  hold: { type: Boolean, default: false },
  // It may have arrived already: asking again is allowed even then.
  repeat: { type: Boolean, default: false },
  // The buttons do not count yet.
  waiting: { type: Boolean, default: false }
})
const emit = defineEmits<{ send: []; discard: [] }>()

const { status, position, duration, toggle, seek } = useRecordingPlayer(() => props.recording)

const running = computed(() => status.value === 'playing' || status.value === 'loading')
const clock = computed(() => formatClock(status.value === 'playing' || position.value > 0 ? position.value : duration.value))
const spoken = computed(() => t('voiceMessage.positionText', { current: sayLength(position.value), total: sayLength(duration.value) }))
const line = computed(() => {
  if (props.sending) return t('voiceRecorder.sending')
  if (status.value === 'failed') return t('voiceRecorder.playFailed')
  return props.locked || t('voiceRecorder.notSent')
})
</script>

<template>
  <div class="border border-mnema-border bg-mnema-elevated p-2.5" data-voice-preview>
    <p class="px-1.5 pt-0.5 pb-2.5 text-sm text-mnema-muted" data-voice-line>{{ line }}</p>
    <!-- Too narrow for one line (a small phone, large text): the bars go above and get the whole width. -->
    <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
      <button
        type="button"
        class="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-mnema-surface text-mnema-text hover:bg-mnema-hover focus-ring"
        :aria-disabled="waiting || undefined"
        :aria-label="running ? $t('voiceRecorder.pause') : $t('voiceRecorder.listen')"
        v-tooltip="running ? $t('voiceRecorder.pause') : $t('voiceRecorder.listen')"
        data-voice-listen
        @click="toggle"
      >
        <Pause v-if="running" class="h-5 w-5" aria-hidden="true" />
        <Play v-else class="h-5 w-5" aria-hidden="true" />
      </button>
      <VoiceSeekBar
        class="min-w-0 max-w-80 flex-1 @max-[21rem]:-order-1 @max-[21rem]:max-w-none @max-[21rem]:basis-full"
        :bars="recordingBars(recording)"
        :position="position"
        :duration="duration"
        :label="$t('voiceRecorder.position')"
        :spoken="spoken"
        @seek="seek"
      />
      <span class="shrink-0 font-mono text-[0.9375rem] font-medium tabular-nums text-mnema-text" data-voice-time>{{ clock }}</span>
      <button
        type="button"
        class="ml-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-mnema-surface text-mnema-body-ink hover:bg-mnema-hover hover:text-mnema-text focus-ring aria-disabled:opacity-50"
        :aria-disabled="sending || waiting || undefined"
        :aria-label="$t('voiceRecorder.delete')"
        v-tooltip="$t('voiceRecorder.delete')"
        data-voice-discard
        @click="sending || emit('discard')"
      >
        <Trash2 class="h-5 w-5" aria-hidden="true" />
      </button>
      <button
        type="button"
        class="btn btn-primary focus-ring flex h-11 w-11 shrink-0 items-center justify-center rounded-full p-0 disabled:bg-mnema-surface disabled:text-mnema-tertiary"
        :disabled="!repeat && (hold || !!locked)"
        :aria-disabled="sending || waiting || undefined"
        :aria-label="$t('chat.send')"
        v-tooltip="$t('chat.send')"
        data-voice-send
        @click="emit('send')"
      >
        <LoaderCircle v-if="sending" class="h-5 w-5 motion-safe:animate-spin" aria-hidden="true" />
        <ArrowUp v-else class="h-5 w-5" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>
