// The one running recording of this page. Whatever ends it (the button, the
// clock, a hidden page, a Talk, another conversation, a microphone that goes
// away) lets go of the microphone at once and keeps what was recorded; only
// "delete", signing out and another account in this browser throw it away.
// Nothing leaves the device here.
import { computed, shallowRef, triggerRef, watch } from 'vue'
import { onVisibilityChange, pageHidden } from '../../shared/lib/pageVisibility'
import { newNonce } from '../../stores/chat/messagePost'
import { useVoiceStore } from '../../stores/voice'
import { useToastStore } from '../../stores/toast'
import { t } from '../../i18n'
import { DRAFT_SESSION_KEY, onDraftSessionEnd } from '../lib/drafts'
import {
  RECORDING_BITS_PER_SECOND, RECORDING_LIMIT_MS, RECORDING_SLICE_MS, RECORDING_TYPE, recordingEnd, recordingProblem, type RecordingProblem
} from '../lib/voiceRecording'
import { encodePeaks, liveBars } from '../lib/voiceLevels'
import { withLength } from '../lib/webmLength'
import { openVoiceMeter, type VoiceMeter } from '../lib/voiceMeter'
import { dropRecording, keepRecording, maybeSent, recordings, sending } from './voiceRecordings'

const TICK_MS = 100
/** How long a stopped recorder may take to hand over its last sound; then what is there counts. */
export const LAST_SLICE_MS = 2000

export interface CaptureRequest {
  slot: string
  channelId: string
  parentId: string | null
  /** The microphone chosen in the audio settings, '' for the default one. */
  deviceId: string
  /** The recording ends before it gets larger than this. */
  maxBytes: number
  /** Told why there is no recording, or that it held no sound data. */
  onProblem: (problem: RecordingProblem) => void
}

interface Capture extends CaptureRequest {
  // 'asking': the browser has not given the microphone yet; 'ending': the last sound is on its way;
  // 'packing': its preview is made; 'over': kept or thrown away.
  phase: 'asking' | 'recording' | 'ending' | 'packing' | 'over'
  startedAt: number
  elapsedMs: number
  /** The clock ends it here: just before five minutes, or before the file gets too large. */
  endsAtMs: number
  levels: number[]
  chunks: Blob[]
  bytes: number
  /** Everything to let go of when the recording ends. */
  releases: Array<() => void>
  recorder: MediaRecorder | null
}

const current = shallowRef<Capture | null>(null)
/** Recordings whose last sound is on its way; another one may run already. */
const ending = new Set<Capture>()

/** What a composer shows of the running recording. */
export const capture = computed(() => {
  const c = current.value
  return c && { slot: c.slot, phase: c.phase, elapsedMs: c.elapsedMs, left: Math.ceil((c.endsAtMs - c.elapsedMs) / 1000), bars: liveBars(c.levels) }
})

function letGo(c: Capture) {
  for (const release of c.releases.splice(0)) release()
}

/** Nothing more comes of it: whatever its recorder still says is not heard. */
function close(c: Capture) {
  c.phase = 'over'
  letGo(c)
  if (current.value === c) current.value = null
}

/** The recorder said its last word (or did not in time): the recording waits for "send". */
async function settle(c: Capture) {
  if (c.phase !== 'ending') return
  c.phase = 'packing'
  const file = new Blob(c.chunks, { type: 'audio/webm' })
  const playable = await withLength(file, c.elapsedMs).catch(() => file)
  // Signed out meanwhile.
  if (c.phase !== 'packing') return
  close(c)
  if (!file.size) {
    c.onProblem('empty')
    return
  }
  const { slot, channelId, parentId } = c
  keepRecording({
    slot, channelId, parentId, file, url: URL.createObjectURL(playable),
    seconds: Math.max(1, Math.round(c.elapsedMs / 1000)), peaks: encodePeaks(c.levels), nonce: newNonce()
  })
}

function measure(c: Capture) {
  c.elapsedMs = Math.min(performance.now() - c.startedAt, c.endsAtMs)
}

function finish(c: Capture) {
  if (c.phase === 'asking') close(c)
  if (c.phase !== 'recording') return
  measure(c)
  c.phase = 'ending'
  // The recorder first: it still hands over what it holds. Then the microphone, without waiting for that.
  if (c.recorder?.state !== 'inactive') c.recorder?.stop()
  letGo(c)
  const late = setTimeout(() => void settle(c), LAST_SLICE_MS)
  c.releases.push(() => clearTimeout(late))
  ending.add(c)
  c.releases.push(() => ending.delete(c))
  triggerRef(current)
}

function discard(c: Capture) {
  close(c)
  if (c.recorder && c.recorder.state !== 'inactive') c.recorder.stop()
}

/** Ends the recording and keeps it. One that was only asking for the microphone is given up. */
export function finishCapture() {
  if (current.value) finish(current.value)
}

/** Ends the recording and throws it away. */
export function discardCapture() {
  if (current.value) discard(current.value)
}

/** The conversation is left: its recording ends and waits there. */
export function leaveCapture(slot: string) {
  if (current.value?.slot === slot) finishCapture()
}

/** Signing out, another community: nothing of the member stays, not even what is still ending. */
export function clearRecordings() {
  discardCapture()
  for (const c of [...ending]) discard(c)
  for (const slot of [...recordings.keys()]) dropRecording(slot)
}

/** Whether somebody signed in anew in another tab. A sign-out there leaves no session behind. */
function replacedElsewhere(): boolean {
  try { return localStorage.getItem(DRAFT_SESSION_KEY) !== null } catch { return false }
}

// Signed out in another tab, or another account signed in there: the cookie is no longer the one it was recorded under.
// After a sign-in there this tab may go on as it was, where a recording that is gone looks like one that was sent.
// One on its way answers for itself (useVoiceSend).
onDraftSessionEnd(() => {
  const waiting = [...recordings.values()].filter(r => !sending.has(r.nonce))
  const unsent = current.value?.phase === 'recording' || ending.size > 0 || waiting.some(r => !maybeSent.has(r.nonce))
  const unknown = waiting.some(r => maybeSent.has(r.nonce))
  clearRecordings()
  if ((!unsent && !unknown) || !replacedElsewhere()) return
  useToastStore().error(t(unsent ? 'voiceRecorder.signedOut' : 'voiceRecorder.signedOutUnknown'))
})

/** Reactive: a recording runs or waits to be sent; both are lost with the page. */
export function anyRecordingHeld(): boolean {
  return current.value !== null || recordings.size > 0
}

function tick(c: Capture, meter: VoiceMeter) {
  measure(c)
  c.levels.push(meter.level())
  triggerRef(current)
  if (c.elapsedMs >= c.endsAtMs) finish(c)
}

function takeSlice(c: Capture, slice: Blob) {
  if (slice.size) c.chunks.push(slice)
  c.bytes += slice.size
  if (c.phase !== 'recording') return
  measure(c)
  // Once announced, the end stays where it is.
  if (c.endsAtMs === RECORDING_LIMIT_MS) c.endsAtMs = recordingEnd(c.elapsedMs, c.bytes, c.maxBytes)
  // A recorder that suddenly gives far more than before does not get to the end of the countdown.
  if (c.bytes >= c.maxBytes) finish(c)
}

function record(c: Capture, stream: MediaStream) {
  const recorder = new MediaRecorder(stream, { mimeType: RECORDING_TYPE, audioBitsPerSecond: RECORDING_BITS_PER_SECOND })
  c.recorder = recorder
  recorder.ondataavailable = event => takeSlice(c, event.data)
  // The recorder also stops on its own: the microphone was unplugged, or it failed.
  recorder.onstop = () => { finish(c); void settle(c) }
  recorder.onerror = () => finish(c)
  for (const track of stream.getAudioTracks()) track.onended = () => finish(c)
  recorder.start(RECORDING_SLICE_MS)
  const meter = openVoiceMeter(stream)
  const timer = setInterval(() => tick(c, meter), TICK_MS)
  c.releases.push(() => { clearInterval(timer); meter.close() })
  c.startedAt = performance.now()
  c.phase = 'recording'
  triggerRef(current)
}

const stopTracks = (stream: MediaStream) => { for (const track of stream.getTracks()) track.stop() }

/** Asks for the microphone and records. A recording that runs elsewhere on the page ends first and is kept there. */
export async function startCapture(request: CaptureRequest) {
  finishCapture()
  const c: Capture = { ...request, phase: 'asking', startedAt: 0, elapsedMs: 0, endsAtMs: RECORDING_LIMIT_MS, levels: [], chunks: [], bytes: 0, releases: [], recorder: null }
  current.value = c
  const voice = useVoiceStore()
  c.releases.push(
    // While the browser still asks, its own question may cover the page.
    onVisibilityChange(hidden => { if (hidden && c.phase === 'recording') finish(c) }),
    // Before the Talk asks for the microphone itself.
    watch(() => voice.currentChannelId, talk => { if (talk) finish(c) }, { flush: 'sync' })
  )
  try {
    const device = request.deviceId ? { deviceId: { ideal: request.deviceId } } : {}
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, ...device } })
    // Given up while the browser asked: the microphone closes again unused.
    if (c.phase !== 'asking' || pageHidden.value) {
      stopTracks(stream)
      close(c)
      return
    }
    c.releases.push(() => stopTracks(stream))
    record(c, stream)
  } catch (error) {
    if (c.phase === 'over') return
    close(c)
    c.onProblem(recordingProblem(error))
  }
}
