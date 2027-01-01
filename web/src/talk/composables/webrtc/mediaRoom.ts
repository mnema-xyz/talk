// What the call (see lib/media) has to tell the member about its protection and its connection.
import { t } from '../../../i18n'
import { frameWorkerDidNotLoad, whenFrameWorkerMissing } from '../../../lib/media/frameWorkerKeep'
import type { StopReason } from '../../../lib/media/ownClock'
import { useToastStore } from '../../../stores/toast'

let unprotectedAnnounced = false
let connectionAnnounced = false
// The notice given was to load the page anew. Kept: the file may arrive late, and the member's choice stays theirs.
let toldToReload = false
let releaseUnprotected: () => void = () => {}

/** What to stop when the call turns out to carry media unprotected. */
export function onMediaUnprotected(release: () => void) {
  releaseUnprotected = release
}

/** True once this call has been found unprotected: nothing new may start on it. */
export function mediaUnprotected() {
  return unprotectedAnnounced
}

/** True when the member was told that the microphone stays off in this call, and not to load the page anew. */
export function microphoneStaysOff() {
  return unprotectedAnnounced && !toldToReload
}

/** A new call, or the end of one, starts the warnings over. */
export function resetMediaAnnouncements() {
  unprotectedAnnounced = false
  connectionAnnounced = false
  announcePaused(null)
}

export function announceMediaUnprotected() {
  if (unprotectedAnnounced) return
  unprotectedAnnounced = true
  toldToReload = frameWorkerDidNotLoad()
  releaseUnprotected()
  sayUnprotected()
}

export function sayUnprotected() {
  // A file that did not load is not a browser that cannot protect the Talk.
  const key = frameWorkerDidNotLoad() ? 'voice.frameWorkerMissing' : 'voice.mediaUnprotected'
  useToastStore().error(t(key))
}

whenFrameWorkerMissing(announceMediaUnprotected)

// How long the "no media connection" notice stays: it explains something the
// member cannot fix alone, so it outlives the usual five seconds.
const CONNECTION_NOTICE_MS = 20_000

// What the member is told when its own clock stopped the sending.
const PAUSED: Record<StopReason, string> = {
  apart: 'voice.pausedApart',
  missing: 'voice.pausedMissing',
  silent: 'voice.pausedSilent',
  'own-key': 'voice.pausedOldKeys',
  'old-key': 'voice.pausedOldKeys',
}
let paused: { text: string, toast: number | null } | null = null

/**
 * Why this member does not send at the moment (OwnClock.stop), or null when it
 * does. The notice stays until it sends again, or until the member closes it.
 */
export function announcePaused(reason: StopReason | null) {
  const text = reason === null ? null : PAUSED[reason]
  if (text === (paused?.text ?? null)) return
  if (paused?.toast != null) useToastStore().dismiss(paused.toast)
  paused = text === null ? null : { text, toast: useToastStore().error(t(text), { stays: true }) }
}

/** True once this call has told the member that no media connection came up. */
export function mediaConnectionAnnounced() {
  return connectionAnnounced
}

/**
 * The browser could not reach the voice server (ICE failed): once per call,
 * say that the network is the likely cause. Without a TURN relay on offer the
 * server's operator is the one who can help, so the notice says so.
 */
export function announceNoMediaConnection(relayOffered: boolean) {
  if (connectionAnnounced) return
  connectionAnnounced = true
  useToastStore().push({ type: 'info', text: t(relayOffered ? 'voice.noMediaConnectionRelay' : 'voice.noMediaConnection'), duration: CONNECTION_NOTICE_MS })
}
