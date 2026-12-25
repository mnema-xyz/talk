import { ABSENT_MS, HEARTBEAT_MS, MAINTENANCE_MS } from './bounds'
import type { clock } from './clock'
import type { Leaf } from './groupTree'
import { LEASE_MS } from './sendPermit'

// Rules 8 and 9 of doc/talk-lead.md: a member judges the tree it seals for by
// its own clock, whatever the server says. Nothing here waits, sends or draws
// keys: whoever follows the group reports what happened and asks what may be done.

/** A member of my tree that was not connected for this long in total. */
export const MISSING_MS = 80_000
/** No proof that a member was there since. */
export const SILENT_MS = 45 * 60_000
/** My own key, and another member's, since it was last renewed. */
export const OWN_KEY_MS = 40 * 60_000
export const OTHER_KEY_MS = 75 * 60_000
/**
 * After this long without a renewal a member is taken out, however awake it is.
 * An honest one renews its key after half an hour and stops itself after
 * OWN_KEY_MS. It is less than SILENT_MS, because a member whose heartbeats are
 * worthless shows with nothing else than its renewals that it is there.
 */
export const REMOVE_KEY_MS = 42 * 60_000
/** Away for longer than this in total: I come back with a new key. */
export const AWAY_MS = 15_000
/**
 * For this long after the last message of mine that the server answered I go on
 * sending without its word, so nobody hears a short drop. That is enough for a page
 * that pings every 5 seconds and gives up a silent connection after 10. It is
 * no longer because the others open a state they left for 30 seconds, and because
 * I count everybody as missing meanwhile, which must not bring honest members to MISSING_MS.
 */
export const WORD_MS = 20_000
// The wall clock ran ahead of the monotonic one by this much: the machine slept.
const SLEPT_MS = 1000
// Whoever does not lead leaves the removal of a silent member to the lead for this long.
const LEAD_FIRST_MS = 60_000
// Everybody sends a heartbeat when somebody comes in. A newcomer has them after
// NEWCOMER_MS; nobody is removed for silence before SETTLED_MS.
const NEWCOMER_MS = 120_000
const SETTLED_MS = 150_000

/**
 * Why I must not send. `apart` from the group I am until I hear the server or
 * have a new key; the member is told of the others (announcePaused).
 */
export type StopReason = 'apart' | 'missing' | 'silent' | 'own-key' | 'old-key'

/** What I know of one leaf. It outlives the leaf's place in my tree: being let in again starts none of its limits anew. */
interface Watched {
  readonly id: string
  readonly signer: string
  key: string
  renewedAt: number
  /** I saw it come in or be renewed at that time. Else its key is older than that, and I do not know how old. */
  ageKnown: boolean
  /** By my own ears since I came in, or null. */
  heardAt: number | null
  /** Its last sure sign of life, for the permission to send. Time in which I did not send is left out. */
  aliveAt: number
  /** The sender's time in its newest heartbeat. An older one is a copy. */
  lastBeat: number
  /** The least time between a heartbeat's own time and mine when it came. More than that is delay. */
  delay: number
  missingMs: number
  missingSince: number | null
  /** I do not hear the server: it may be gone, and only the next word tells whether it was. */
  assumed: boolean
  /** It was taken out of the group. When it is there again, its member was let in anew. */
  out: boolean
}

export class OwnClock {
  private readonly leaves = new Map<string, Watched>()
  /** The other members of my tree. */
  private tree = new Map<string, Watched>()
  private epoch = -1
  /** When each state since I came in began, by its epoch. */
  private readonly began = new Map<number, number>()
  private enteredAt: number | null = null
  private ownKey = ''
  private ownRenewedAt = 0
  private lastEntryAt = 0
  /** Until when I sent in the last group I held. */
  private leftAt = 0
  private beatAt = -Infinity
  private beatOwed = true

  /** Who has a connection, by the server's word. */
  private here = new Set<string>()
  private told = false
  /** The state I hold is the group's current one, and I was not away for too long. Else I am about to get a new key. */
  private current = false
  private awayMs = 0
  /** When I sent the newest message the server has answered. */
  private answeredAt: number
  /** The same, but only while my state was the current one: from then on WORD_MS runs. */
  private wordAt: number
  private wokeAt = -Infinity
  private skew: number
  /** When anything here ran last. The permission to send, given then, ended LEASE_MS later at the latest. */
  private ranAt: number

  constructor(private readonly me: string, private readonly time: Pick<typeof clock, 'now' | 'wall'>) {
    this.answeredAt = this.wordAt = this.ranAt = time.now()
    this.skew = time.wall() - this.answeredAt
  }

  // What the server says.

  /**
   * I am connected, `ids` are too. `askedAt` is when I sent the message this
   * answers. When my state is not `current` any more I ask for a new key, and go
   * on sending in the old one until it comes, but no longer than without a connection.
   */
  room(ids: Iterable<string>, askedAt: number, current: boolean) {
    const now = this.now()
    this.here = new Set(ids)
    this.stopCounting(now)
    if (!this.told) {
      this.awayMs += now - this.answeredAt
      this.beatOwed = true
    }
    this.told = true
    this.current = current && this.awayMs <= AWAY_MS
    this.answered(askedAt)
    this.count(now)
  }

  /** One seat changed. A held one is not connected. */
  seat(id: string, connected: boolean) {
    if (connected) this.here.add(id)
    else this.here.delete(id)
    this.count(this.now())
  }

  /** The server answered what I sent at `sentAt`. */
  answered(sentAt: number) {
    this.now()
    // An answer from before a sleep says nothing about now.
    if (sentAt >= this.wokeAt) this.answeredAt = Math.max(this.answeredAt, sentAt)
    if (this.told && this.current) this.wordAt = this.answeredAt
  }

  /** My connection is gone. Everybody who was there may have left since the server's last word. */
  lost() {
    this.now()
    this.told = false
    for (const leaf of this.tree.values()) {
      if (leaf.missingSince !== null) continue
      leaf.missingSince = this.wordAt
      leaf.assumed = true
    }
  }

  /** Whether I need a new key when I come back now. */
  needsNewKey(): boolean {
    const now = this.now()
    return this.awayMs + (this.told ? 0 : now - this.answeredAt) > AWAY_MS
  }

  // What happens to my group.

  /** I was let in, or founded the group. */
  enter(epoch: number, leaves: ReadonlyMap<string, Leaf>) {
    this.drop()
    const now = this.now()
    this.enteredAt = this.ownRenewedAt = now
    // It is silent for as long as I sent after its last sign of life.
    for (const leaf of this.leaves.values()) leaf.aliveAt = now - Math.max(0, this.leftAt - leaf.aliveAt)
    this.current = true
    this.wordAt = this.answeredAt
    this.awayMs = 0
    this.began.clear()
    this.take(epoch, leaves, now, null)
  }

  /** I followed a commit, or mine was taken. */
  follow(epoch: number, leaves: ReadonlyMap<string, Leaf>) {
    const now = this.now()
    for (const [old, at] of this.began) if (now - at > SILENT_MS) this.began.delete(old)
    this.take(epoch, leaves, now, now)
  }

  /** The server took a commit that lets this member in anew. What it says about who is connected is its word alone, so its word is enough for this too. */
  letInAnew(id: string) {
    for (const leaf of this.leaves.values()) if (leaf.id === id) leaf.out = true
  }

  /** My state is not the current one any more. As in `room`, I go on sending in it for a while. */
  behind() {
    this.current = false
  }

  /** I hold no state any more, and send nothing. */
  drop() {
    const now = this.now()
    this.stopCounting(now)
    if (this.enteredAt !== null) this.leftAt = this.sentUntil(now)
    this.enteredAt = null
    this.tree.clear()
  }

  /** A leaf I did not know starts with a clean slate. One I knew goes on with its limits, but I have to hear it anew. */
  private take(epoch: number, leaves: ReadonlyMap<string, Leaf>, now: number, newcomerHeardAt: number | null) {
    this.stopCounting(now)
    const before = this.tree
    this.tree = new Map()
    this.epoch = epoch
    this.began.set(epoch, now)
    for (const [id, { signer, key, fresh }] of leaves) {
      if (id === this.me) {
        if (key !== this.ownKey) this.ownRenewedAt = now
        this.ownKey = key
        continue
      }
      const leaf = this.leaves.get(signer) ?? { id, signer, key, renewedAt: now, ageKnown: false, heardAt: null, aliveAt: now, lastBeat: -Infinity, delay: Infinity, missingMs: 0, missingSince: null, assumed: false, out: false }
      this.leaves.set(signer, leaf)
      this.tree.set(id, leaf)
      const stays = before.get(id) === leaf
      const seen = stays || newcomerHeardAt !== null
      if (!stays) {
        leaf.heardAt = newcomerHeardAt
        leaf.ageKnown ||= seen
        this.lastEntryAt = now
        this.beatOwed = true
      }
      // Let in anew, but with its old signature key: the server counts the time away from zero, and so do I. Else a
      // member that does so again and again would silence me. The other limits go on, they need proof from it.
      if (leaf.out || (fresh && leaf.key !== key)) leaf.missingMs = 0
      if (leaf.key !== key) this.renewed(leaf, now, seen, stays)
      leaf.key = key
    }
    const inTree = new Set(this.tree.values())
    for (const leaf of this.leaves.values()) leaf.out = !inTree.has(leaf)
    this.count(now)
  }

  private renewed(leaf: Watched, now: number, seen: boolean, stays: boolean) {
    leaf.renewedAt = now
    leaf.ageKnown = seen
    // It signed that in the state before. The server cannot tell a worthless heartbeat from a good one, so a member that
    // renews its key must not silence me with those.
    if (stays) leaf.heardAt = leaf.aliveAt = now
  }

  /** The missing time of every member runs that the server does not call connected. */
  private count(now: number) {
    if (!this.told) return
    this.stopCounting(now)
    for (const [id, leaf] of this.tree) if (!this.here.has(id)) leaf.missingSince = now
  }

  private stopCounting(now: number) {
    const end = this.countedUntil(now)
    for (const [id, leaf] of this.tree) {
      const wasThere = leaf.assumed && this.here.has(id)
      if (leaf.missingSince !== null && !wasThere) leaf.missingMs += Math.max(0, end - leaf.missingSince)
      leaf.missingSince = null
      leaf.assumed = false
    }
  }

  private countedUntil(now: number): number {
    return this.told ? now : this.sentUntil(now)
  }

  /** Without the server's word I send for WORD_MS and no longer. */
  private sentUntil(now: number): number {
    return Math.min(now, this.wordAt + WORD_MS)
  }

  /** For how long I have had my key. */
  ownKeyAge(): number {
    return this.now() - this.ownRenewedAt
  }

  // Heartbeats and silence.

  /**
   * A heartbeat that the leaf `signer` signed in state `epoch` at `sentAt` of its
   * own clock. It counts for any state since I came in. The server may have kept
   * it back: whoever judges a removal gives the member the benefit of the
   * doubt and dates it to the end of that state. The permission to send dates it
   * to the beginning, and no later than the sender's own clock says: the server
   * may have kept back the commit before it as well.
   */
  heard(id: string, signer: string, epoch: number, sentAt: number) {
    const leaf = this.tree.get(id)
    if (!leaf || leaf.signer !== signer || sentAt <= leaf.lastBeat) return
    const now = this.now()
    leaf.lastBeat = sentAt
    leaf.delay = Math.min(leaf.delay, now - sentAt)
    const began = this.began.get(epoch)
    if (began === undefined) return
    const ended = this.began.get(epoch + 1) ?? now
    leaf.heardAt = Math.max(leaf.heardAt ?? ended, ended)
    leaf.aliveAt = Math.max(leaf.aliveAt, Math.min(began, sentAt + leaf.delay))
  }

  /** Asked every MAINTENANCE_MS: true when a heartbeat is to be sent now. With a key that is too old I am silent, so the others remove me. */
  takeBeat(): boolean {
    const now = this.now()
    if (!this.told || !this.current || this.tree.size === 0) return false
    if (now - this.ownRenewedAt >= OWN_KEY_MS || !(this.beatOwed || now - this.beatAt >= HEARTBEAT_MS)) return false
    this.beatAt = now
    this.beatOwed = false
    return true
  }

  /** Connected members to take out: I heard nothing of them for ABSENT_MS, or they never renew their key. */
  toRemove(iLead: boolean): string[] {
    const now = this.now()
    const patience = iLead ? 0 : LEAD_FIRST_MS
    const quiet = (leaf: Watched) => now - this.lastHeard(leaf)
    const connected = [...this.tree].filter(([, leaf]) => leaf.missingSince === null)
    const silent = connected.filter(([, leaf]) => quiet(leaf) > ABSENT_MS + patience)
    const settled = now - this.lastEntryAt > SETTLED_MS || silent.some(([, leaf]) => quiet(leaf) > 2 * ABSENT_MS)
    const stale = connected.filter(([, leaf]) => now - leaf.renewedAt >= REMOVE_KEY_MS + patience)
    return [...new Set([...settled ? silent : [], ...stale].map(([id]) => id))]
  }

  /**
   * Somebody wants `id` removed, and I know better: I heard it lately, and I know that its key is young. I may have learned
   * of a renewal later than the server did, so I give way when an honest member would have stopped itself.
   */
  refusesRemoval(id: string): boolean {
    const leaf = this.tree.get(id)
    if (!leaf || leaf.missingSince !== null || !leaf.ageKnown || this.now() - leaf.renewedAt >= OWN_KEY_MS) return false
    const limit = leaf.heardAt === null ? NEWCOMER_MS : ABSENT_MS - MAINTENANCE_MS
    return this.now() - this.lastHeard(leaf) <= limit
  }

  private lastHeard(leaf: Watched): number {
    return leaf.heardAt ?? (this.enteredAt as number)
  }

  // The permission to send.

  /** Why I must not send now, or null. */
  stop(): StopReason | null {
    const { reason, at } = this.firstLimit()
    return this.now() >= at ? reason : null
  }

  /** For how long the frame worker may seal if it hears nothing more (MediaGuard.maySend). */
  sendFor(): number {
    return Math.min(LEASE_MS, Math.max(0, this.firstLimit().at - this.now()))
  }

  /** The limit that is reached first if nothing more happens. */
  private firstLimit(): { reason: StopReason, at: number } {
    const now = this.now()
    if (this.enteredAt === null) return { reason: 'apart', at: now }
    let first: { reason: StopReason, at: number } = { reason: 'apart', at: this.wordAt + WORD_MS }
    const limit = (reason: StopReason, at: number) => { if (at < first.at) first = { reason, at } }
    limit('own-key', this.ownRenewedAt + OWN_KEY_MS)
    for (const leaf of this.tree.values()) {
      if (leaf.missingSince !== null) limit('missing', leaf.missingSince + MISSING_MS - leaf.missingMs)
      else if (leaf.missingMs >= MISSING_MS) limit('missing', now)
      limit('silent', leaf.aliveAt + SILENT_MS)
      limit('old-key', leaf.renewedAt + OTHER_KEY_MS)
    }
    return first
  }

  /**
   * The monotonic clock, which may stand still while the machine sleeps. When
   * the wall clock ran ahead meanwhile, the server's last answer is that much
   * older: I wait for a new one. If only the wall clock was set, that is all it costs.
   */
  private now(): number {
    const now = this.time.now()
    const skew = this.time.wall() - now
    if (skew - this.skew > SLEPT_MS) {
      this.answeredAt -= skew - this.skew
      // I did send until now, so what counts meanwhile has counted.
      this.wordAt = Math.max(this.wordAt - (skew - this.skew), Math.min(this.wordAt, now - WORD_MS))
      this.wokeAt = now
    }
    this.skew = skew
    // Nothing ran here since `ranAt`, so soon after it I stopped sending: what counts as missing ends there too.
    const stoodStill = this.countedUntil(now) - this.ranAt - LEASE_MS
    if (stoodStill > 0) for (const leaf of this.tree.values()) if (leaf.missingSince !== null) leaf.missingSince += stoodStill
    this.ranAt = now
    return now
  }
}
