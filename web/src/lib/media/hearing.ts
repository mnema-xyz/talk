import { clock } from './clock'
import type { FrameStats } from './frame'

// A member whose frames arrive and do not open is one stretch, which ends only when one of its frames opens or when none
// arrives for this long: whoever speaks now and then (the microphone is muted most of the time, Opus DTX sends nothing in
// a pause) is quiet for many seconds between two frames.
const GAP_MS = 30_000

/** Whose frames arrive here and do not open, and since when. */
export class Hearing {
  private readonly unreadable = new Map<string, { since: number, last: number }>()

  /** What the frame worker counted in the last second, by publisher. */
  note(senders: Record<string, FrameStats>) {
    const now = clock.now()
    for (const [id, { opened, unreadable }] of Object.entries(senders)) {
      if (opened > 0) this.unreadable.delete(id)
      else if (unreadable > 0) {
        const before = this.unreadable.get(id)
        this.unreadable.set(id, { since: before && now - before.last <= GAP_MS ? before.since : now, last: now })
      }
    }
  }

  /** By member, in ms of the media clock. */
  since(): ReadonlyMap<string, number> {
    const now = clock.now()
    for (const [id, { last }] of this.unreadable) if (now - last > GAP_MS) this.unreadable.delete(id)
    return new Map([...this.unreadable].map(([id, { since }]) => [id, since]))
  }

  /** What did not open under the keys before says nothing about new ones. */
  clear() {
    this.unreadable.clear()
  }
}
