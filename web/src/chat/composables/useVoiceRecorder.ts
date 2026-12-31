// The voice recorder of one composer: whether it is offered, and what starts
// and ends a recording there. The recording itself is voiceCapture.ts.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { usePermissionsStore } from '../../stores/permissions'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useVoiceStore } from '../../stores/voice'
import { canRecordVoice, iosTooOldToRecord, recordingRoom, type RecordingProblem } from '../lib/voiceRecording'
import { capture, finishCapture, leaveCapture, startCapture } from './voiceCapture'
import { recordings } from './voiceRecordings'
import { pauseVoicePlayback } from './recordingPlayer'
import { useComposerCovers } from './useComposerCovers'
import { useSwapGuard } from './useSwapGuard'

/** Where a composer's recordings belong and go to. */
export interface VoicePlace {
  /** A channel id, or `thread:<id>`. */
  slot: string
  channelId: string
  parentId: string | null
}

/** Letting go of the button after this much recording ends it; a shorter press was a tap, and the recording goes on. */
export const HOLD_MS = 700

export function useVoiceRecorder(place: () => VoicePlace | null, mayPost: () => boolean) {
  const features = useServerFeaturesStore()
  const voice = useVoiceStore()
  const permissions = usePermissionsStore()
  const supported = canRecordVoice()

  // While the page loads there is a composer without a channel: a press there would go nowhere.
  const wanted = computed(() => features.has('messages.voice') && mayPost() && place() !== null)
  const offered = computed(() => wanted.value && supported)
  const needsNewerIos = computed(() => wanted.value && !supported && iosTooOldToRecord())
  const inTalk = computed(() => Boolean(voice.currentChannelId))

  const here = computed(() => (capture.value && capture.value.slot === place()?.slot ? capture.value : null))
  const asking = computed(() => here.value?.phase === 'asking')
  const kept = computed(() => recordings.get(place()?.slot ?? ''))
  /** The recording or its preview takes the place of the field. */
  const open = computed(() => Boolean(kept.value || (here.value && !asking.value)))

  /** A recording runs in another composer of the page. */
  const elsewhere = computed(() => capture.value?.phase === 'recording' && !here.value)
  const swap = useSwapGuard(() => {
    if (open.value) return kept.value ? 'preview' : 'recording'
    return asking.value ? 'asking' : 'field'
  })
  // Without voice messages the composer is what it was.
  const guards = computed(() => (offered.value || open.value ? swap.guards : {}))

  const lastProblem = ref<RecordingProblem | null>(null)
  // "You are in a Talk" goes with the Talk.
  const problem = computed(() => (lastProblem.value === 'talk' && !inTalk.value ? null : lastProblem.value))

  function start() {
    const at = place()
    if (!at || !offered.value || open.value) return
    lastProblem.value = inTalk.value ? 'talk' : null
    if (inTalk.value) return
    pauseVoicePlayback()
    void startCapture({
      ...at, deviceId: voice.selectedInputDeviceId, maxBytes: recordingRoom(permissions.maxUploadMb),
      onProblem: why => { if (place()?.slot === at.slot) lastProblem.value = why }
    })
  }

  /** The button was let go: the end of a hold, or of a mere tap. Nothing is sent by it. */
  function release() {
    if (here.value && here.value.elapsedMs >= HOLD_MS) finishCapture()
  }

  // The conversation is left, or the composer is gone: the microphone closes, the recording waits there.
  watch(() => place()?.slot, (_, left) => {
    lastProblem.value = null
    if (left) leaveCapture(left)
  }, { flush: 'sync' })
  // Something opened over the recording: nobody sees it run any more. It waits in its preview.
  watch(useComposerCovers(() => !!place()?.parentId), (now, before) => {
    const at = place()
    if (at && now > before) leaveCapture(at.slot)
  }, { flush: 'sync' })
  onBeforeUnmount(() => { const at = place(); if (at) leaveCapture(at.slot) })

  return { offered, needsNewerIos, inTalk, asking, elsewhere, settled: swap.ready, guards, recording: here, kept, open, problem, start, release, dismiss: () => { lastProblem.value = null } }
}
