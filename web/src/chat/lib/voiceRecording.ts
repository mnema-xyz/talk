// The rules of recording a voice message: what a browser must be able to do,
// how long and how large a recording may get, and what went wrong when the
// microphone could not be had.

/** The one form the server takes (doc/api-stability.md): Opus in WebM. */
export const RECORDING_TYPE = 'audio/webm;codecs=opus'
/**
 * Speech in Opus is clear at this rate, and five minutes stay near 1.3 MB. Left
 * to themselves, browsers take four times as much, which the server refuses.
 */
export const RECORDING_BITS_PER_SECOND = 32_000
/** A recording ends a little before 5:00: no recorder stops on the exact packet. */
export const RECORDING_LIMIT_MS = 299_500
/** From here on the end is announced. */
export const RECORDING_WARN_SECONDS = 30
/** The largest file the server reads. */
export const RECORDING_MAX_BYTES = 4 * 1024 * 1024
/** How often the recorder hands over what it has. */
export const RECORDING_SLICE_MS = 1000

/** Why no recording runs. 'talk': the member is in a Talk; the rest is about the microphone, or a recording without any sound data. */
export type RecordingProblem = 'talk' | 'blocked' | 'missing' | 'busy' | 'failed' | 'empty'

/** Whether this browser can make the file the server takes. */
export function canRecordVoice(): boolean {
  if (typeof MediaRecorder === 'undefined' || typeof navigator === 'undefined') return false
  // Without https there is no microphone at all.
  return typeof navigator.mediaDevices?.getUserMedia === 'function' && MediaRecorder.isTypeSupported(RECORDING_TYPE)
}

/** An iPhone or iPad whose system is older than the first one that can record (18.4). */
export function iosTooOldToRecord(userAgent: string = navigator.userAgent): boolean {
  const version = /(?:iPhone|iPad|iPod).*? OS (\d+)_(\d+)/.exec(userAgent)
  if (!version) return false
  const major = Number(version[1])
  return major < 18 || (major === 18 && Number(version[2]) < 4)
}

/** Before that a recording is too young to tell how fast it grows: the first slice is mostly the head of the file. */
const RATE_KNOWN_MS = 10_000

/**
 * When a recording ends, in ms after its start: just before five minutes, or so
 * that its file does not outgrow `room`. The second is told only once it is
 * near; from there on the clock decides, so the seconds that are announced are
 * the ones that are left.
 */
export function recordingEnd(elapsedMs: number, bytes: number, room: number): number {
  if (elapsedMs < RATE_KNOWN_MS) return RECORDING_LIMIT_MS
  // A quiet stretch says little about the words to come: never less than the rate that was asked for.
  const perMs = Math.max(bytes / elapsedMs, RECORDING_BITS_PER_SECOND / 8 / 1000)
  const left = Math.max(0, room - bytes) / perMs
  return left <= RECORDING_WARN_SECONDS * 1000 ? Math.min(elapsedMs + left, RECORDING_LIMIT_MS) : RECORDING_LIMIT_MS
}

/** How many bytes a recording may have: the server's limit or the member's upload limit, less what one more slice can add. */
export function recordingRoom(maxUploadMb: number | null): number {
  const limit = maxUploadMb === null ? RECORDING_MAX_BYTES : Math.min(RECORDING_MAX_BYTES, maxUploadMb * 1024 * 1024)
  return limit - 64 * 1024
}

export function recordingProblem(error: unknown): RecordingProblem {
  switch (error instanceof Error || error instanceof DOMException ? error.name : '') {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'blocked'
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'missing'
    case 'NotReadableError':
    case 'AbortError':
      return 'busy'
    default:
      return 'failed'
  }
}
