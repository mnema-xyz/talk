// The finished recordings that were not sent yet: at most one per composer (a
// channel, a thread), in memory only, like the files of an attachment tray.
// They stay with their conversation while another one is open.
import { shallowReactive } from 'vue'

export interface VoiceRecording {
  /** The composer it belongs to: a channel id, or `thread:<id>`. */
  readonly slot: string
  readonly channelId: string
  /** The thread it answers in. */
  readonly parentId: string | null
  readonly file: Blob
  /** Object URL of the copy the preview plays (webmLength.ts). */
  readonly url: string
  readonly seconds: number
  /** 64 loudness bytes in base64. */
  readonly peaks: string
  /** The id of its send: however often it is tried, the server keeps one message. */
  readonly nonce: string
}

export const recordings = shallowReactive(new Map<string, VoiceRecording>())

/** The nonces of the recordings that are on their way to the server. */
export const sending = shallowReactive(new Set<string>())

/**
 * The nonces of recordings the server may have although no answer came, with the time of that try: it knows a repeat,
 * whatever holds back a new message, but only for as long as it keeps the id (REPEAT_SAFE_MS).
 */
export const maybeSent = shallowReactive(new Map<string, number>())

export function keepRecording(recording: VoiceRecording) {
  dropRecording(recording.slot)
  recordings.set(recording.slot, recording)
}

export function dropRecording(slot: string) {
  const held = recordings.get(slot)
  if (!held) return
  URL.revokeObjectURL(held.url)
  recordings.delete(slot)
  maybeSent.delete(held.nonce)
}
