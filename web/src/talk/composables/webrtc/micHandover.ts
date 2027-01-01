import { isWebKit } from '../../../shared/lib/webkit'
import type { RtcState } from './state'

/**
 * How long after a page of this tab went away with its call the next page leaves the microphone alone, in WebKit. A
 * microphone opened sooner was sometimes silent for as long as it stayed open, although the old page stops its tracks as
 * it leaves, and opening it again did not help. Opened after this time it never was. Seen with WebKit's test microphone
 * only. Not every early one is silent, and what else plays a part is not known: do not read it as a fixed window.
 */
export const HANDOVER_MS = 1500

/** `leftAt`: when this tab's last page went away during a call (voiceSession.track), null when none did. */
export function expectHandover(st: RtcState, leftAt: number | null) {
  if (leftAt !== null && isWebKit(navigator.userAgent)) st.micFrom = leftAt + HANDOVER_MS
}

/** Ms until the microphone may be opened; 0 for a page that took nothing over. Never more than the whole time, also when the clock was set back. */
export function handoverLeft(st: RtcState): number {
  return Math.min(HANDOVER_MS, Math.max(0, st.micFrom - Date.now()))
}

/** Resolves when the microphone may be opened. */
export function handoverOver(st: RtcState): Promise<void> {
  const left = handoverLeft(st)
  return left > 0 ? new Promise(resolve => { setTimeout(resolve, left) }) : Promise.resolve()
}
