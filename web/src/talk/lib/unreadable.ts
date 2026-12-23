// A member whose media frames arrive but do not open (see lib/media: the call
// counts them per publisher and reports since when). The Talk shows that in
// steps, so that an ordinary change of the keys, which is over in about a
// second, never shows anything, and never promises more than is true.

/** From this long on, the member's tile says the connection is being rebuilt. */
export const REBUILDING_AFTER_MS = 3000
/** From this long on, a member who cannot hear most of the others is offered to join again. */
export const NOTICE_AFTER_MS = 15_000
/** From this long on, the tile stops saying that anything is being rebuilt. */
export const LOST_AFTER_MS = 30_000
/** A screen reader hears at most one change per member in this time. */
export const SPEAK_GAP_MS = 30_000

export type UnreadableState = 'rebuilding' | 'lost'

/** How far along a member is, given when their frames stopped opening (undefined: not at all). */
export function unreadableState(since: number | undefined, now: number): UnreadableState | null {
  if (since === undefined) return null
  const lasted = now - since
  if (lasted >= LOST_AFTER_MS) return 'lost'
  return lasted >= REBUILDING_AFTER_MS ? 'rebuilding' : null
}

/** Whether this member's silence is old enough to count towards the notice. */
export function noticeDue(since: number | undefined, now: number): boolean {
  return since !== undefined && now - since >= NOTICE_AFTER_MS
}

/**
 * Whether the fault is likely on this side: the members I cannot hear are more
 * than half of those who send sound. A minority is most likely their own fault,
 * and no action of mine helps.
 */
export function cutOff(unheard: number, senders: number): boolean {
  return unheard > 0 && unheard * 2 > senders
}
