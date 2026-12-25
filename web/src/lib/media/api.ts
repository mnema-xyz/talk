import type { Enter, PageMessage } from './lineMessages'
import type { StopReason } from './ownClock'
import type { MediaVerification } from './verify'
import type { FrameSource } from './frame'

/** What the call has to tell the page. */
export interface CallListener {
  /** New keys are in use. */
  key(): void
  /** A message of the media group for the server. */
  send(channelId: string, message: PageMessage): void
  /** A message of the server is missing: only a new connection helps. */
  reconnect(): void
  /** The server let me in and knows nothing of a media group: it is another version than this page. */
  unanswered(): void
  /** Why nothing of mine is sent at the moment, or null when it is. Told again and again. */
  paused(reason: StopReason | null): void
  /** The safety code of the keys in use, or null while there are none. */
  verification(verification: MediaVerification | null): void
}

export interface MediaCall {
  start(channelId: string, userId: string): void
  /** The media group's part of the voice_join to send now on this connection. Null when the call is over or cannot take part. */
  enter(): Promise<Enter | null>
  /** The connection to the server is gone. */
  lost(): void
  /** A message of the media group; `n` counts them since the last enter. */
  receive(type: string, n: number, body: unknown): void
  /** The server answered what I sent at this time of the media clock. */
  answered(sentAt: number): void
  stop(): void
  listen(listener: CallListener): void
  /**
   * Seals what a sender sends. `source` is what the line carries (microphone,
   * camera, screen, screen sound); it is bound into every frame. `layer` (0..3)
   * marks a line of a screen share's layers, whose frames then carry that
   * layer in their stream ID. `dtx` says the line's Opus encoder uses DTX:
   * the empty frames it hands over while silent are then not sent.
   */
  protectSender(sender: RTCRtpSender, source: FrameSource, layer?: number, dtx?: boolean): boolean
  /**
   * Arms a receiver before its line receives anything. A browser applies a
   * receiver transform only if it was set before then, and the publisher of a
   * line is not known until the track event, so a prepared receiver opens
   * nothing until protectIncoming names it.
   */
  prepareIncoming(receiver: RTCRtpReceiver): boolean
  /** `source` is what the SFU says this line carries; a frame that names another source does not open. */
  protectIncoming(receiver: RTCRtpReceiver | undefined, senderId: string, source: FrameSource): boolean
  /**
   * Whether this browser can seal call media. Asked before a join; when it
   * answers false the join is refused (it rejects when the code that seals could not be loaded: the join is refused as well, with another message). A call without this method is taken to
   * be able, and the per-line protect calls above still refuse unsealed media.
   */
  canSeal?(): Promise<boolean>
  /**
   * Members whose frames arrive here and do not open, with the time (ms on the
   * lifecycle clock) since which that has been so. No entry for a member that is
   * heard, or that has sent nothing for 30 seconds: a pause between two words
   * does not end it. A call without this method reports nobody.
   */
  unreadableSince?(): ReadonlyMap<string, number>
  /** False for a protected line of which not one frame has arrived where frames are sealed and opened. A call without this method knows of none. */
  carried?(line: RTCRtpSender | RTCRtpReceiver): boolean
}

const disabled: MediaCall = {
  start() {},
  enter: () => Promise.resolve(null),
  lost() {},
  receive() {},
  answered() {},
  stop() {},
  listen() {},
  protectSender: () => false,
  prepareIncoming: () => false,
  protectIncoming: () => false,
}

let installed: MediaCall | null = null
let factory: (() => MediaCall) | null = null

export function installMediaCall(call: MediaCall | null) {
  installed = call
}

export function installMediaCallFactory(next: () => MediaCall) {
  factory = next
}

export function mediaCall(): MediaCall {
  if (installed) return installed
  installed = factory ? factory() : disabled
  return installed
}
