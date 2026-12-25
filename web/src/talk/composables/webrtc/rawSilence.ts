import { t } from '../../../i18n'
import { pageHidden } from '../../../shared/lib/pageVisibility'
import { useToastStore } from '../../../stores/toast'
import type { Cx, RtcState } from './state'
import { withAudioSettings } from './audioNotice'
import { resetAwayWatch, watchMicAway, type RawSound } from './awayMic'

// Digital silence is all-zero samples. Anything above -100 dBFS is a live
// capture, however quiet the room is.
const DIGITAL_SILENCE_PEAK = 1e-5
const SUSTAINED_MS = 15_000

/**
 * Taps the raw capture before the AI filter, input volume and the gate. The
 * capture stays enabled whenever it feeds the audio graph; only the fallback
 * that sends it as it is gates it, and there the metering clone is the raw tap.
 */
export function attachRawTap(st: RtcState, ctx: AudioContext, stream: MediaStream) {
  resetAwayWatch(st.awayMic)
  try {
    const source = ctx.createMediaStreamSource(st.meteringTrack ? new MediaStream([st.meteringTrack]) : stream)
    st.rawAnalyser = ctx.createAnalyser()
    st.rawAnalyser.fftSize = 512
    source.connect(st.rawAnalyser)
  } catch (err) {
    console.warn('[WebRTC] Raw capture tap unavailable:', err)
    st.rawAnalyser = null
  }
}

export function detachRawTap(st: RtcState) {
  st.rawAnalyser = null
}

/** A new call warns afresh. */
export function resetNoAudioWatch(st: RtcState) {
  st.noAudioStart = 0
  st.noAudioDismissed = false
  st.noAudioWarned = false
  st.awayMic.marked.value = false
}

function rawSound(st: RtcState, buffer: Float32Array<ArrayBuffer>): RawSound {
  const track = st.rawMicStream?.getAudioTracks()[0]
  if (track?.muted) return 'hardware'
  // A context that is not rendering reads zeros while the mic works (it is sent around the context).
  if (!st.rawAnalyser || st.contextStalled || st.audioContext?.state !== 'running') return null
  st.rawAnalyser.getFloatTimeDomainData(buffer)
  for (const sample of buffer) if (Math.abs(sample) > DIGITAL_SILENCE_PEAK) return 'sound'
  return 'silence'
}

/** Nobody expects to hear the member now. */
function silentByChoice({ voice }: Cx): boolean {
  return voice.isMuted || voice.isMicTesting || (voice.inputMode === 'ptt' && !voice.isPttPressed)
}

/** No warning is wanted; behind another app or tab silence has another reason, which awayMic.ts tells. */
function unwarned({ voice, st }: Cx): boolean {
  return !voice.warnNoAudioDetected || st.noAudioDismissed || pageHidden.value
}

function warn(cx: Cx, cause: RawSound) {
  const { st } = cx
  if (st.noAudioWarned) return
  st.noAudioWarned = true
  useToastStore().info(t(cause === 'hardware' ? 'audio.micHardwareMutedToast' : 'audio.noAudioDetectedToast'), {
    ...withAudioSettings('input-device', { secondary: { label: t('audio.noAudioDismiss'), onClick: () => { st.noAudioDismissed = true } } })
  })
}

const buffer = new Float32Array(512)

/** Warns when the raw capture (not the processed signal) has been silent for a sustained time. */
export function watchRawSilence(cx: Cx) {
  const { st } = cx
  const sound = silentByChoice(cx) ? null : rawSound(st, buffer)
  watchMicAway(cx, sound)
  if (!sound || sound === 'sound' || unwarned(cx)) {
    st.noAudioStart = 0
    return
  }
  if (!st.noAudioStart) st.noAudioStart = Date.now()
  if (Date.now() - st.noAudioStart > SUSTAINED_MS) warn(cx, sound)
}
