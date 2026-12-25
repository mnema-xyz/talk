import { clock } from './clock'

// The page gives the frame worker leave to seal for a moment at a time
// (ownClock.ts), and the worker ends it by its own clock: a page that is frozen
// cannot see who left, so it must not go on sending either.

/** No permission is longer than this. The page renews it every PERMIT_EVERY_MS, and at once when something changed. */
export const LEASE_MS = 10_000
export const PERMIT_EVERY_MS = 2000

export class SendPermit {
  // Nothing goes out before the page says so.
  private until = -Infinity
  private untilWall = -Infinity

  /** Lets the call send for `forMs` from now. Anything that is no positive number ends it. */
  grant(forMs: unknown) {
    const ms = typeof forMs === 'number' && forMs > 0 ? Math.min(forMs, LEASE_MS) : 0
    this.until = clock.now() + ms
    // The monotonic clock may stand still while the machine sleeps.
    this.untilWall = clock.wall() + ms
  }

  valid(): boolean {
    return clock.now() < this.until && clock.wall() < this.untilWall
  }
}
