import { defaultCredentialTypes, type Credential } from 'ts-mls'
import { mediaGroupId, mediaUserId } from './bounds'
import { clock as mediaClock } from './clock'
import { followCommit, joinWelcome, wipe, type Follower, type Held } from './groupFollow'
import type { EpochMaterial } from './groupKeys'
import { GroupLead } from './groupLead'
import { newPackage, type Package } from './groupPackage'
import { suite, wipeConsumed } from './groupTree'
import { isOnLine, Seats } from './groupSeats'
import { openHeartbeat, sealHeartbeat } from './heartbeat'
import { fromBase64, isLineMessage, readServerMessage, toBase64, type Enter, type PageMessage, type ServerBodies, type ServerMessage } from './lineMessages'
import { OwnClock } from './ownClock'

/** A page asks to be let in at most this often. */
export const ASK_MS = 3000

const MAY_COME_FIRST: ReadonlySet<string> = new Set(['media_room', 'media_later'])

/** What a member does after something happened. */
export interface LineStep {
  /** To the server, in this order. */
  out: PageMessage[]
  /** New keys, or null to drop those in use at once. Missing when nothing changes. */
  keys?: LineKeys | null
  /** A message of the server is missing or unreadable: connect again. */
  reconnect?: true
  /** Call `act` at this time (of the clock passed in), if nothing happens before. */
  wakeAt: number | null
}

export interface LineKeys extends EpochMaterial {
  /** The keys of a group I came into, not the next ones of the group I was in. */
  entered: boolean
  /** Nobody was removed, so I may go on sealing under the keys before for a moment. */
  soft: boolean
}


/**
 * One member's way along the line of states the server keeps for a Talk
 * (doc/talk-lead.md): it follows each commit, proves the state it came to, says
 * when it cannot follow, and asks to be let in when it does not hold the
 * current state. When it is its turn it makes the commits (groupLead.ts). It has
 * no socket and no timer.
 */
export class GroupLine {
  readonly clock: OwnClock
  private held: Held | null = null
  /** Keys of mine are in use, of this state or of one I had to leave. */
  private keyed = false
  private run: string | null = null
  /** Who makes the commits, as the server says. */
  lead: string | null = null
  private readonly seats = new Seats()
  private number = 0
  /** How many messages of this connection I read; null while there is none. */
  private count: number | null = null
  private told = false
  private enteredAt = 0
  private pack: Package | null = null
  /** I wait to be let in: my own seat has a package. */
  private asked = false
  private nextAsk = -Infinity
  /** The leaves that were in a group of mine. Their packages are used up. */
  private readonly met = new Set<string>()
  private lastBeatAt = -Infinity
  private queue: Promise<unknown> = Promise.resolve()
  private step: LineStep = { out: [], wakeAt: null }
  private readonly leading: GroupLead

  private constructor(private readonly me: Follower, private readonly credential: Credential, private readonly time: typeof mediaClock) {
    this.clock = new OwnClock(me.userId, time)
    this.leading = new GroupLead(me, credential)
  }

  static async open(userId: string, channelId: string, time: typeof mediaClock = mediaClock): Promise<GroupLine | null> {
    const id = mediaUserId(userId)
    const groupId = mediaGroupId(channelId)
    if (!id || !groupId) return null
    const credential: Credential = { credentialType: defaultCredentialTypes.basic, identity: new TextEncoder().encode(id) }
    return new GroupLine({ userId: id, groupId, cs: await suite() }, credential, time)
  }

  /** A connection is there: the group's part of the voice_join to send on it. */
  enter(): Promise<Enter> {
    return this.inTurn(async () => {
      this.count = 0
      this.told = false
      this.enteredAt = this.time.now()
      if (this.clock.needsNewKey()) this.fallBehind()
      const { text } = await this.renewPackage()
      return { state: this.held?.claim ?? null, package: text }
    })
  }

  /** The connection is gone. Messages of it that are still under way count no longer. */
  lost(): Promise<void> {
    return this.inTurn(() => { this.disconnect() })
  }

  /** A message of the server with its number `n` on this connection. */
  receive(type: string, n: number, body: unknown): Promise<LineStep> {
    return this.steps(async () => {
      // The first message of a stay has the number 1. Another one belongs to my last stay on the same connection.
      if (this.count === null || (this.count === 0 && n !== 1)) return
      this.count += 1
      const known = isLineMessage(type)
      const message = readServerMessage(type, body)
      if (n !== this.count || (known && !message) || (message && !this.told && !MAY_COME_FIRST.has(message.type))) {
        return this.connectAgain()
      }
      // A type this page does not know is only counted.
      if (message) await this.take(message)
    })
  }

  /** Does what had to wait (LineStep.wakeAt). */
  act(): Promise<LineStep> {
    return this.steps(() => undefined)
  }

  /** Every MAINTENANCE_MS: my heartbeat, when it is due, and what only time brings about. */
  tick(): Promise<LineStep> {
    return this.steps(async () => {
      const held = this.held
      if (!held || !this.clock.takeBeat()) return
      this.lastBeatAt = Math.max(this.time.now(), this.lastBeatAt + 1)
      const beat = await sealHeartbeat(held.material.key.signer, this.me.groupId, this.me.userId, held.material.epoch, this.lastBeatAt)
      if (beat) this.step.out.push({ type: 'media_beat', body: { heartbeat: toBase64(beat) } })
    })
  }

  /** The call is over. */
  close(): Promise<void> {
    return this.inTurn(() => {
      this.disconnect()
      this.release()
      this.dropPackage()
    })
  }

  private inTurn<T>(run: () => T | Promise<T>): Promise<T> {
    const done = this.queue.then(run)
    this.queue = done.catch(() => undefined)
    return done
  }

  private steps(run: () => Promise<void> | undefined): Promise<LineStep> {
    return this.inTurn(async () => {
      const step: LineStep = { out: [], wakeAt: null }
      this.step = step
      await run()
      if (this.leading.isUnanswered(this.time.now())) this.connectAgain()
      if (!this.told) return step
      await this.doMyPart()
      await this.askIfNeeded()
      const wakes = [this.leading.wakeAt, this.needsPlace() ? this.nextAsk : null].filter(at => at !== null)
      if (wakes.length > 0) step.wakeAt = Math.min(...wakes)
      return step
    })
  }

  private connectAgain() {
    this.disconnect()
    this.step.reconnect = true
  }

  private disconnect() {
    this.count = null
    this.told = false
    this.leading.lost()
    this.clock.lost()
  }

  // What the server says.

  private async take(message: ServerMessage): Promise<void> {
    switch (message.type) {
      case 'media_room': return this.onRoom(message.body)
      case 'media_commit': return this.onCommit(message.body)
      case 'media_beat': return this.onBeat(message.body)
      case 'media_seat': this.onSeat(message.body); break
      case 'media_lead': break
      case 'media_refused': if (this.leading.refused(message.body, this.time.now())) this.fallBehind(); break
      case 'media_later': this.onLater(message.body); return
      case 'media_proposal': this.seats.propose(message.body.user_id, message.body.proposal); return
    }
    this.onPlace(message.body)
  }

  private onRoom(room: ServerBodies['media_room']) {
    // Another run has the same numbers soon, and nothing of mine counts in it.
    if (this.run !== null && this.run !== room.run) {
      this.release()
      this.seats.renewals.clear()
    }
    this.run = room.run
    this.moveTo(room.number)
    this.seats.room(room.seats)
    this.asked = false
    this.onOwnSeat(room.seats.find(seat => seat.user_id === this.me.userId))
    this.told = true
    if (this.held && this.held.name !== room.name) this.fallBehind()
    this.clock.room(this.seats.connected(), this.enteredAt, this.held !== null)
    // The time until this answer counts too.
    if (this.clock.needsNewKey()) this.fallBehind()
    this.onPlace(room)
  }

  private onSeat(seat: ServerBodies['media_seat']) {
    this.seats.change(seat)
    if (seat.user_id === this.me.userId) this.onOwnSeat(seat)
    this.clock.seat(seat.user_id, seat.status === 'here')
  }

  private onOwnSeat(seat: Partial<ServerBodies['media_seat']> = {}) {
    // Nothing else says whether I wait.
    this.asked = seat.package !== undefined
    // The server does not take me for one who holds the state, even if mine is the current one.
    if (this.asked || seat.old_key) this.fallBehind()
  }

  /** Where the group stands now. */
  private onPlace({ number, lead }: { number: number, lead: string | null }) {
    this.lead = lead
    this.moveTo(number)
    if (number === 0) {
      if (this.held) this.nextAsk = -Infinity
      this.release()
    } else if (this.held && this.held.claim.number !== number) this.fallBehind()
  }

  private onLater({ wait_ms }: ServerBodies['media_later']) {
    // Before the room it says the same of the state I came with.
    this.fallBehind()
    this.asked = false
    this.nextAsk = Math.max(this.nextAsk, this.time.now() + wait_ms)
  }

  /** A proposal is for one state. */
  private moveTo(number: number) {
    if (number !== this.number) this.seats.renewals.clear()
    this.number = number
  }

  private async onBeat({ user_id: id, heartbeat }: ServerBodies['media_beat']): Promise<void> {
    const held = this.held
    const verifier = held?.material.key.verifiers.get(id)
    const wire = fromBase64(heartbeat)
    const beat = verifier && wire ? await openHeartbeat(verifier, this.me.groupId, id, wire) : null
    if (held && beat) this.clock.heard(id, held.leaves.get(id)?.signer ?? '', beat.epoch, beat.at)
  }

  private async onCommit(taken: ServerBodies['media_commit']): Promise<void> {
    const adds = taken.adds ?? []
    // From now on the server counts anew how long they are away, whether I follow or not. So do I.
    for (const { user_id } of adds) this.clock.letInAnew(user_id)
    const mine = adds.find(add => add.user_id === this.me.userId)
    if (taken.by === this.me.userId) await this.goOn(taken)
    else if (mine) await this.comeIn(taken, mine.package_id)
    else if (this.held?.claim.number === taken.base) await this.follow(taken, this.held)
    this.seats.taken(taken)
    this.onPlace(taken)
  }

  // The way along the line.

  /** What there is to do, if it is my turn. */
  private async doMyPart(): Promise<void> {
    const { held, number, lead, seats, met, clock } = this
    const message = await this.leading.act({ held, number, seats, met, clock, now: this.time.now(), leads: lead === this.me.userId })
    if (!message) return
    // The others know it now, and so does whoever follows a commit with it.
    if (message.type === 'media_propose') this.seats.propose(this.me.userId, message.body.proposal)
    this.step.out.push(message)
  }

  /** The server took a commit of mine. */
  private async goOn(taken: ServerBodies['media_commit']): Promise<void> {
    this.asked = false
    const mine = await this.leading.taken(taken, this.held, this.run as string)
    if (mine) this.hold(mine.next, !this.held, !!this.held && !mine.removes)
    else this.release()
  }

  private async follow(taken: ServerBodies['media_commit'], held: Held): Promise<void> {
    if (taken.removes?.includes(this.me.userId)) return this.release()
    const state = taken.renews?.includes(this.me.userId) ? this.leading.renewed(held.state) : held.state
    const next = await followCommit(this.me, { ...held, state }, taken, {
      packageOf: id => this.seats.all.get(id)?.package,
      proposalOf: id => this.seats.renewals.get(id)?.text,
      waitingKeys: () => this.seats.offers().map(([id, { key }]) => [id, key]),
      isUsed: signer => this.met.has(signer),
      refusesRemoval: id => isOnLine(this.seats.all.get(id)) && this.clock.refusesRemoval(id),
    })
    if (!next) {
      wipe(state) // with a renewal of mine it is not the one I hold
      this.release()
      this.complain(taken.number)
      return
    }
    this.hold(next, false, !taken.removes?.length)
    this.prove(next)
  }

  private async comeIn(taken: ServerBodies['media_commit'], packageId: string): Promise<void> {
    const pack = this.pack
    this.asked = false
    // Made for a package I replaced: I cannot open it, and ask with another one.
    if (pack?.id !== packageId || this.run === null) return
    const next = await joinWelcome(this.me, pack.own, taken, this.run)
    if (next?.leaves.get(this.me.userId)?.signer !== pack.signer) return this.complain(taken.number)
    this.hold(next, true, false)
    this.prove(next)
    // It is good for one join. The state goes on with its other keys.
    this.pack = null
    wipeConsumed([pack.own.privatePackage.initPrivateKey])
  }

  private hold(next: Held, entered: boolean, soft: boolean) {
    if (this.held) wipe(this.held.state, next.state)
    this.held = next
    this.leading.forgetRenewal()
    for (const { signer } of next.leaves.values()) this.met.add(signer)
    if (entered) this.clock.enter(next.material.epoch, next.leaves)
    else this.clock.follow(next.material.epoch, next.leaves)
    this.step.keys = { ...next.material, entered, soft }
    this.keyed = true
  }

  private prove(state: Held) {
    this.step.out.push({ type: 'media_proof', body: { state: state.claim } })
  }

  private complain(number: number) {
    this.step.out.push({ type: 'media_complain', body: { number } })
  }

  /** My state is not the current one. I go on sending in it until I am let in again, for as long as my clock allows. */
  private fallBehind() {
    this.letGo()
    this.clock.behind()
  }

  /** My state is worth nothing any more. */
  private release() {
    this.letGo()
    this.clock.drop()
    if (this.keyed) this.step.keys = null
    this.keyed = false
  }

  private letGo() {
    if (this.held) wipe(this.held.state)
    this.held = null
    this.leading.left()
  }

  /** Whoever does not hold the current state asks to be let in, unless it waits already or is founding a group. */
  private async askIfNeeded(): Promise<void> {
    const now = this.time.now()
    if (!this.needsPlace() || now < this.nextAsk) return
    this.nextAsk = now + ASK_MS
    this.asked = true
    this.step.out.push({ type: 'media_offer', body: { package: (await this.renewPackage()).text } })
  }

  private needsPlace(): boolean {
    return this.told && !this.held && !this.asked && !this.leading.isWaiting
  }

  private async renewPackage(): Promise<Package> {
    this.dropPackage()
    return this.pack = await newPackage(this.credential, this.me)
  }

  private dropPackage() {
    if (this.pack) wipeConsumed(Object.values(this.pack.own.privatePackage))
    this.pack = null
  }
}
