import { t } from '../../../i18n'
import { useToastStore } from '../../../stores/toast'
import type { Cx, RtcState } from './state'
import { withAudioSettings } from './audioNotice'

// Digital silence is all-zero samples. Anything above -100 dBFS is a live
// capture, however quiet the room is.
const DIGITAL_SILENCE_PEAK = 1e-5
const SUSTAINED_MS = 15_000
/** How long a new capture may deliver nothing but zeros before it is opened again: a headset may need a second or two. */
export const DEAD_CAPTURE_MS = 3000
/** A microphone that is meant to be silent (a switch on the headset, a virtual device) is not opened again and again. */
export const MAX_RECAPTURES = 2

/**
 * Taps the raw capture before the AI filter, input volume and the gate. The
 * capture stays enabled whenever it feeds the audio graph; only the fallback
 * that sends it as it is gates it, and there the metering clone is the raw tap.
 */
export function attachRawTap(st: RtcState, ctx: AudioContext, stream: MediaStream) {
  st.captureState = 'new'
  st.captureDeadSince = 0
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

/** A new call warns afresh, and may open its microphone again. */
export function resetNoAudioWatch(st: RtcState) {
  st.noAudioStart = 0
  st.noAudioDismissed = false
  st.noAudioWarned = false
  st.recaptures = 0
}

type Cause = 'silence' | 'hardware'
type Reading = Cause | 'sound' | null

/** What the raw capture delivers now; null: it cannot be read. */
function readCapture(st: RtcState, buffer: Float32Array<ArrayBuffer>): Reading {
  const track = st.rawMicStream?.getAudioTracks()[0]
  if (track?.muted) return 'hardware'
  // A context that is not rendering reads zeros while the mic works (it is sent around the context).
  if (!st.rawAnalyser || st.contextStalled || st.audioContext?.state !== 'running') return null
  st.rawAnalyser.getFloatTimeDomainData(buffer)
  for (const sample of buffer) if (Math.abs(sample) > DIGITAL_SILENCE_PEAK) return 'sound'
  return 'silence'
}

function skips({ voice, st }: Cx): boolean {
  if (!voice.warnNoAudioDetected || st.noAudioDismissed || voice.isMuted || voice.isMicTesting) return true
  return voice.inputMode === 'ptt' && !voice.isPttPressed
}

function warn(cx: Cx, cause: Cause) {
  const { st } = cx
  if (st.noAudioWarned) return
  st.noAudioWarned = true
  useToastStore().info(t(cause === 'hardware' ? 'audio.micHardwareMutedToast' : 'audio.noAudioDetectedToast'), {
    ...withAudioSettings('input-device', { secondary: { label: t('audio.noAudioDismiss'), onClick: () => { st.noAudioDismissed = true } } })
  })
}

const buffer = new Float32Array(512)

/**
 * WebKit sometimes gives a page that was just reloaded a capture that looks alive (running context, track live and not
 * muted) and delivers zeros for good: the gate stays closed and nobody hears the member. A capture without a single
 * sample since it was opened is therefore opened again. One that is silent for a good reason looks the same from here,
 * which is why MAX_RECAPTURES ends it.
 */
function watchDeadCapture({ voice, st, hooks }: Cx, reading: Reading) {
  if (reading === 'sound') { st.captureState = 'heard'; return }
  if (st.captureState !== 'new' || voice.isMicTesting) return
  if (reading !== 'silence') { st.captureDeadSince = 0; return }
  st.captureDeadSince ||= Date.now()
  if (Date.now() - st.captureDeadSince < DEAD_CAPTURE_MS) return
  // Asked for once, however long the browser takes to open a new one.
  st.captureState = 'dead'
  if (st.recaptures >= MAX_RECAPTURES) return
  st.recaptures++
  hooks.captureDead()
}

/** Watches the raw capture (not the processed signal): opens a dead one again, and warns of a sustained silence. */
export function watchRawSilence(cx: Cx) {
  const { st } = cx
  const reading = readCapture(st, buffer)
  watchDeadCapture(cx, reading)
  const cause = reading === 'sound' || skips(cx) ? null : reading
  if (!cause) {
    st.noAudioStart = 0
    return
  }
  if (!st.noAudioStart) st.noAudioStart = Date.now()
  if (Date.now() - st.noAudioStart > SUSTAINED_MS) warn(cx, cause)
}
