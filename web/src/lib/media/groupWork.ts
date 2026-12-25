import type { Held } from './groupFollow'
import type { Offer } from './groupPackage'
import { isOnLine, type Seat, type Seats } from './groupSeats'
import type { OwnClock } from './ownClock'

// What there is to do in the media group, and whose turn it is (doc/talk-lead.md,
// rule 4): the lead does all work at once, and anybody else what has waited for
// 5 seconds, a guest for 10. How it is done is in groupLead.ts.

/** The lead alone has a piece of work for this long. */
export const LEAD_ALONE_MS = 5000
/** And the members among themselves before a guest: twice as long. */
export const GUESTS_AFTER_MS = 2 * LEAD_ALONE_MS
/** The others wait a random moment longer, up to this or so much for each member, so that they do not all commit at once. */
const SPREAD_MS = 500
const SPREAD_PER_MEMBER_MS = 20
/** The same work is not sent again sooner after a refusal, unless something has changed. */
const AGAIN_MS = 5000
/** A member the server calls awake is left alone for this long. */
const SPARED_MS = 60_000
/** Whoever is here with an old key asks to be let in within this time, because the server lets it wait for 15 seconds at most. */
const ASKS_WITHIN_MS = 20_000
// The server takes 150 names besides the additions, and a member let in anew is one of them.
/** So that the welcome fits: it holds the tree, about 270 bytes for each member, and about 140 for each it lets in. */
const ADDS_PER_COMMIT = 20
const NAMES_PER_COMMIT = 150 - ADDS_PER_COMMIT

/** Where a member stands when it looks for work. */
export interface Scene {
  me: string
  now: number
  /** The number of the group's state, 0 when there is no group. */
  number: number
  held: Held | null
  leads: boolean
  seats: Seats
  met: ReadonlySet<string>
  clock: OwnClock
  /** My own key is due. */
  renews: boolean
}

/** The content of a commit that is to be made. */
export interface Work {
  adds: Map<string, Offer>
  /** Who is taken out and not let in anew. */
  outs: string[]
  renews: Map<string, string>
  /** My own key is due, and the commit is worth making for that alone. */
  own: boolean
  /** One of `outs`, whom my own clock wants out while the server calls it connected. */
  doubted?: string
  /** The same for the same work in the same place. */
  mark: string
}

/** A piece of work: how long to leave it alone at least, and what a commit needs for it. */
interface Piece { after: number, put(work: Work): void }
/** Nothing can be done about it now, but its clock runs all the same. */
const LATER: Piece = { after: Infinity, put: () => undefined }

/** The clocks of the work, one for each piece. They run on whatever is committed meanwhile, until it is done. */
export class Turns {
  private readonly since = new Map<string, number>()
  private readonly spared = new Map<string, number>()
  private refusal = { mark: '', until: 0 }
  /** My share of the longest wait, another one in each state. */
  private spread = { number: -1, share: 0 }
  /** When there may be work for me if nothing happens before. */
  wakeAt: number | null = null

  /** What I should commit now, or null. */
  next(scene: Scene): Work | null {
    const { number, now, leads, seats, me } = scene
    const pieces = this.look(scene)
    for (const key of this.since.keys()) if (!pieces.has(key)) this.since.delete(key)
    for (const key of pieces.keys()) if (!this.since.has(key)) this.since.set(key, now)
    this.wakeAt = null
    const alone = leads ? 0 : seats.all.get(me)?.guest ? GUESTS_AFTER_MS : LEAD_ALONE_MS
    const spread = leads ? 0 : this.spreadFor(scene)
    const turns = [...pieces].map(([key, { after, put }]) => ({ put, at: (this.since.get(key) as number) + Math.max(after, alone) + spread }))
    const next = Math.min(...turns.filter(({ at }) => at > now).map(({ at }) => at))
    // Only what is due: else one piece of worthless work makes everybody commit at once whatever is new.
    const due = turns.filter(({ at }) => at <= now)
    if (due.length === 0) return this.later(next)
    const work: Work = { adds: new Map(), outs: [], renews: new Map(), own: false, mark: '' }
    for (const { put } of due) put(work)
    work.mark = [number, leads, ...[...work.adds.values()].map(({ text }) => text), ...work.outs, ...work.renews.values()].join()
    return work.mark === this.refusal.mark && now < this.refusal.until ? this.later(Math.min(next, this.refusal.until)) : work
  }

  /** The server did not take this work, or nobody could do it. */
  refused({ doubted, mark }: Work, now: number, isStillHere: boolean) {
    if (isStillHere && doubted !== undefined) this.spared.set(doubted, now + SPARED_MS)
    else this.refusal = { mark, until: now + AGAIN_MS }
  }

  private later(at: number): null {
    if (at < Infinity) this.wakeAt = at
    return null
  }

  private spreadFor({ number, seats }: Scene): number {
    if (number !== this.spread.number) this.spread = { number, share: Math.random() }
    return this.spread.share * Math.max(SPREAD_MS, seats.all.size * SPREAD_PER_MEMBER_MS)
  }

  private look(scene: Scene): Map<string, Piece> {
    const { me, number, held, leads, seats, met } = scene
    // One with a signature key I met was used before.
    const offers = new Map(seats.offers().filter(([id, { signer }]) => id !== me && !met.has(signer)))
    const letIn = (id: string, offer: Offer) => ({ after: 0, put: ({ adds }: Work) => { if (adds.size < ADDS_PER_COMMIT) adds.set(id, offer) } })
    // Whoever founds a group lets in whom it likes.
    if (!held) return new Map(number === 0 ? [['found', { after: 0, put: work => offers.forEach((offer, id) => { letIn(id, offer).put(work) }) }]] : [])
    const pieces = new Map<string, Piece>([...offers].map(([id, offer]) => [`in ${offer.text}`, letIn(id, offer)]))
    if (leads && scene.renews) pieces.set('own', { after: 0, put: (work) => { work.own = true } })
    const doubted = this.doubted(scene)
    for (const id of held.leaves.keys()) {
      const seat = seats.all.get(id)
      if (id === me || (isOnLine(seat) && id !== doubted)) continue
      pieces.set(`out ${id}`, offers.has(id) ? LATER : { after: isAboutToAsk(seat) && id !== doubted ? ASKS_WITHIN_MS : 0, put: (work) => {
        if (hasRoom(work)) work.outs.push(id)
        if (id === doubted) work.doubted = id
      } })
    }
    this.lookForRenewals(pieces, scene, held, doubted)
    return pieces
  }

  /** The renewals that were proposed. Nobody gets a key that somebody else showed first. */
  private lookForRenewals(pieces: Map<string, Piece>, { me, seats }: Scene, { leaves }: Held, doubted: string | undefined) {
    const nameOf = (id: string) => `renew ${id} ${leaves.get(id)?.key}`
    const keys = new Set([...seats.all.values()].map(({ offer }) => offer?.key))
    for (const [id, renewal] of seats.renewals) {
      if (id === me || id === doubted || !isOnLine(seats.all.get(id)) || !renewal || renewal.signer !== leaves.get(id)?.signer || keys.has(renewal.key)) continue
      keys.add(renewal.key)
      pieces.set(nameOf(id), { after: 0, put: (work) => { if (hasRoom(work)) work.renews.set(id, renewal.text) } })
    }
    // A proposal ends with its state, but the wait of its member only with a new key.
    for (const id of leaves.keys()) if (this.since.has(nameOf(id)) && !pieces.has(nameOf(id))) pieces.set(nameOf(id), LATER)
  }

  /** The first member my own clock wants out although it is on the line. One at a time: a refusal does not say whom it is about. */
  private doubted({ now, leads, seats, clock }: Scene): string | undefined {
    return clock.toRemove(leads).find(id => isOnLine(seats.all.get(id)) && (this.spared.get(id) ?? 0) <= now)
  }
}

function hasRoom({ outs, renews }: Work): boolean {
  return outs.length + renews.size < NAMES_PER_COMMIT
}

/** It is here with an old key and has no package yet, or not any more. */
function isAboutToAsk(seat: Seat | undefined): boolean {
  return seat !== undefined && seat.connected && seat.package === undefined
}
