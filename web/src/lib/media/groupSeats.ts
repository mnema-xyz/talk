import { readOffer, readRenewal, type Offer, type Renewal } from './groupPackage'
import type { ServerBodies } from './lineMessages'

type SeatInfo = ServerBodies['media_room']['seats'][number]

/** A member's seat in the Talk, by the server's word. */
export interface Seat {
  connected: boolean
  /** It came over a link, so its turn comes after that of the members. */
  guest: boolean
  /** It is not on the line, and the group still has its key. */
  oldKey: boolean
  /** It waits to be let in with this package. */
  package: string | undefined
  /** The same as I read it, or null for one that nobody can use. */
  offer: Offer | null
  /** I cannot let it in with that. */
  noGood: boolean
}

/** Whether a member holds the state: it has a seat, does not wait to be let in and has more than an old key. */
export function isOnLine(seat: Seat | undefined): boolean {
  return seat !== undefined && seat.package === undefined && !seat.oldKey
}

/** Who is in the Talk, and what they handed in: the packages they wait with, and the renewals of their keys. */
export class Seats {
  readonly all = new Map<string, Seat>()
  /** The first one each member proposed in the current state, also when it dropped or left since: a commit on its way may use it. Null for one nobody can use. */
  readonly renewals = new Map<string, Renewal | null>()

  /** The whole room anew. */
  room(seats: readonly SeatInfo[]) {
    this.all.clear()
    for (const seat of seats) this.set(seat)
    this.findCopies([...this.all.keys()])
  }

  change(seat: SeatInfo) {
    this.set(seat)
    this.findCopies([seat.user_id])
  }

  propose(id: string, text: string) {
    if (!this.renewals.has(id)) this.renewals.set(id, readRenewal(id, text))
  }

  /** Whom a commit let in waits no more, and its maker neither. Old keys of these are gone, as of those it took out. */
  taken({ by, adds = [], removes = [] }: ServerBodies['media_commit']) {
    for (const id of [by, ...adds.map(add => add.user_id)]) {
      const seat = this.all.get(id)
      if (seat) Object.assign(seat, { package: undefined, offer: null, oldKey: false })
    }
    for (const id of removes) {
      const seat = this.all.get(id)
      if (seat) seat.oldKey = false
    }
  }

  connected(): string[] {
    return [...this.all].filter(([, seat]) => seat.connected).map(([id]) => id)
  }

  /** The packages that can be used, by member. */
  offers(): [string, Offer][] {
    return [...this.all].flatMap(([id, { offer, noGood }]) => offer && !noGood ? [[id, offer]] : [])
  }

  private set({ user_id: id, status, guest = false, old_key: oldKey = false, package: pack, proposal }: SeatInfo) {
    if (status === 'gone') this.all.delete(id)
    else this.all.set(id, { connected: status === 'here', guest, oldKey, package: pack, offer: pack === undefined ? null : readOffer(id, pack), noGood: false })
    if (proposal !== undefined) this.propose(id, proposal)
  }

  /**
   * A tree holds no key twice. So a key belongs to whoever showed it first, and a package with a key that somebody has
   * already is no good (one with a key of the group MLS itself refuses). Of two in a room I come into I do not know which
   * was first, and use neither.
   */
  private findCopies(ids: readonly string[]) {
    const shown = [...this.all, ...this.renewals].map(([id, by]) => [id, by && ('offer' in by ? by.offer?.key : by.key)])
    for (const id of ids) {
      const seat = this.all.get(id)
      if (seat?.offer) seat.noGood = shown.some(([other, key]) => key === seat.offer?.key && other !== id)
    }
  }
}
