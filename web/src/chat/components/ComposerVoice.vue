<script setup lang="ts">
// What a composer shows of a voice message in the place of its field: the
// running recording, then its preview, and what a screen reader hears of both.
import { computed, nextTick, ref, watch } from 'vue'
import type { PropType } from 'vue'
import { t } from '../../i18n'
import { RECORDING_WARN_SECONDS } from '../lib/voiceRecording'
import { sayLength } from '../composables/recordingPlayer'
import { useVoiceSend } from '../composables/useVoiceSend'
import { capture, discardCapture, finishCapture } from '../composables/voiceCapture'
import { ignoreHeldKey } from '../composables/useSwapGuard'
import { dropRecording, maybeSent, recordings, sending } from '../composables/voiceRecordings'
import VoicePreview from './VoicePreview.vue'
import VoiceRecordingBar from './VoiceRecordingBar.vue'

const props = defineProps({
  // The composer: a channel id, or `thread:<id>`.
  slotKey: { type: String, required: true },
  replyToId: { type: String as PropType<string | null>, default: null },
  // Why nothing can be sent right now, '' when it can.
  locked: { type: String, default: '' },
  // Slow mode is counting down.
  hold: { type: Boolean, default: false },
  // A reply or files sit right on top of it.
  joined: { type: Boolean, default: false },
  // The buttons took each other's place just now and do not count yet: they are dimmed, and a screen reader is told here.
  waiting: { type: Boolean, default: false }
})
const emit = defineEmits<{ sent: []; refused: [error: unknown] }>()

const running = computed(() => (capture.value?.slot === props.slotKey && capture.value.phase !== 'asking' ? capture.value : null))
const kept = computed(() => (running.value ? undefined : recordings.get(props.slotKey)))
const corners = computed(() => (props.joined ? 'rounded-b-xl' : 'rounded-xl'))
const { send } = useVoiceSend({
  sent: recording => { if (recording.slot === props.slotKey) emit('sent') },
  refused: (recording, error) => { if (recording.slot === props.slotKey) emit('refused', error) }
})

// Said aloud: the start, each full minute, the last thirty seconds, the end with its length. Never the running clock.
const minutes = computed(() => Math.floor((running.value?.elapsedMs ?? 0) / 60_000))
const endsSoon = computed(() => running.value !== null && running.value.left <= RECORDING_WARN_SECONDS)
const spoken = computed(() => {
  if (kept.value) return `${t('voiceRecorder.ended', { length: sayLength(kept.value.seconds) })} ${t('voiceRecorder.notSent')}`
  if (!running.value) return ''
  if (endsSoon.value) return t('voiceRecorder.endsSoon', { count: RECORDING_WARN_SECONDS })
  return minutes.value ? t('voiceRecorder.recorded', { length: sayLength(minutes.value * 60) }) : t('voiceRecorder.running')
})

// The button that was pressed is gone afterwards: the focus goes to what took its place, unless the member is busy elsewhere.
const root = ref<HTMLElement | null>(null)
const stage = computed(() => (running.value ? 'running' : kept.value ? 'kept' : ''))
const NEXT_BUTTON = { running: '[data-voice-stop]', kept: '[data-voice-listen]', '': '[data-voice-record]' }
watch(() => [props.slotKey, stage.value] as const, ([slot, now], [before]) => {
  const composer = root.value?.parentElement
  const at = document.activeElement
  if (slot !== before || !composer || (at && at !== document.body && !composer.contains(at))) return
  void nextTick(() => composer.querySelector<HTMLElement>(NEXT_BUTTON[now])?.focus())
})
</script>

<template>
  <div ref="root" @keydown="ignoreHeldKey">
    <p class="sr-only" role="status" data-voice-status>{{ spoken }}</p>
    <VoiceRecordingBar v-if="running" :class="corners" :elapsed-ms="running.elapsedMs" :left="running.left" :bars="running.bars" :waiting="waiting" @stop="finishCapture" @discard="discardCapture" />
    <VoicePreview
      v-else-if="kept"
      :key="kept.nonce"
      :class="corners"
      :recording="kept"
      :sending="sending.has(kept.nonce)"
      :locked="locked"
      :hold="hold"
      :repeat="maybeSent.has(kept.nonce)"
      :waiting="waiting"
      @send="send(kept, replyToId)"
      @discard="dropRecording(slotKey)"
    />
  </div>
</template>
