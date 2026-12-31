import { serverOffset } from '../../shared/lib/clock'

/** This member's clock, corrected to the server's, which decides what "now" is for a "Who's in?". */
export const roundNow = () => new Date(Date.now() + serverOffset.value)

/** How often the labels that name a moment are worked out anew. */
export const CLOCK_MS = 15_000

/** The moment a label was worked out for, to ask for what it says; on a page that slept it is old, and now is. */
export function asShown(shown: Date): Date {
  const now = roundNow()
  return now.getTime() - shown.getTime() <= CLOCK_MS ? shown : now
}
