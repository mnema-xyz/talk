// How long ago something was, when a wrong answer must err on the long side.
// The monotonic clock may stand still while the device sleeps, and the wall clock
// can be set: each alone can say "a second ago" of something that is an hour old.

/** The two clocks of a device that neither slept nor was set differ by less than this. */
const CLOCKS_AGREE_MS = 2000

/** A moment on both clocks of this device. */
export interface Moment { mono: number, wall: number }

export const momentNow = (): Moment => ({ mono: performance.now(), wall: Date.now() })

/** The ms since `then`. Infinity when the clocks disagree about it: the device slept or its clock was set, and nobody can tell for how long. */
export function msSince(then: Moment): number {
  const now = momentNow()
  const [mono, wall] = [now.mono - then.mono, now.wall - then.wall]
  return Math.abs(mono - wall) > CLOCKS_AGREE_MS ? Infinity : Math.max(mono, wall)
}
