import type { Leaf } from './groupTree'
import { MISSING_MS, OTHER_KEY_MS, OwnClock, OWN_KEY_MS, SILENT_MS, type StopReason } from './ownClock'

// A Talk without encryption, second by second: honest members with their own
// clocks, and a server that may lie. It is about what OwnClock is told, not
// about how the group finds together (that is internal/ws/groupline).

const SECOND = 1000
const MINUTE = 60 * SECOND
/** No message is kept back for longer than this. */
const LATE_MS = 8 * SECOND

export type Lie =
  | 'none'
  | 'keeps listing who left'
  | 'keeps listing who left, and has everybody let in again and again'
  | 'calls who left held'
  | 'lists who left again every 50 s'
  | 'refuses one renewal'
  | 'anything'

interface State { epoch: number, leaves: Map<string, Leaf> }

export class Person {
  state: State | null = null
  online = true
  closedAt: number | null = null
  /** The first reason to stop that its own clock gave, and when. */
  stopped: { at: number, why: StopReason } | null = null
  sendingMs = 0
  /** The longest time it did not send. */
  pausedMs = 0
  private quietMs = 0
  renewAt = 30 * MINUTE
  stuckSince: number | null = null
  readonly own: OwnClock
  // A second book of what the server told this member, kept without OwnClock.
  readonly here = new Set<string>()
  readonly missing = new Map<string, number>()
  /** The key of each leaf it met, and since when. Being let in again changes nothing. */
  readonly keys = new Map<string, { key: string, at: number }>()
  /** For how long it sent to a leaf whose owner was gone. */
  readonly wasted = new Map<string, number>()

  heard(sends: boolean, ms: number) {
    if (sends) this.sendingMs += ms
    this.quietMs = sends ? 0 : this.quietMs + ms
    this.pausedMs = Math.max(this.pausedMs, this.quietMs)
  }

  constructor(readonly id: string, readonly phase: number, talk: { now: number }) {
    this.own = new OwnClock(id, { now: () => talk.now, wall: () => talk.now })
  }
}

export class LyingTalk {
  now = 0
  readonly people = new Map<string, Person>()
  readonly broken: string[] = []
  private state: State = { epoch: 0, leaves: new Map() }
  private readonly later: { at: number, run: () => void }[] = []
  private keys = 0

  constructor(private readonly lie: Lie, private readonly target = '', private readonly random: () => number = () => 0.5) {}

  // What members do.

  join(id: string) {
    const person = new Person(id, Math.floor(this.random() * 30) * SECOND, this)
    this.people.set(id, person)
    this.connected(person)
    for (const other of this.others(id)) this.seat(other, id, true)
    this.letIn(person)
  }

  leave(id: string) {
    const person = this.people.get(id)
    if (!person) return
    person.closedAt = this.now
    person.online = false
    const lied = id === this.target
    if (lied && this.listsWhoLeft()) return
    for (const other of this.others(id)) this.seat(other, id, false)
    if (lied && this.lie === 'lists who left again every 50 s') this.blink(id)
  }

  drop(id: string, forMs: number) {
    const person = this.people.get(id)
    if (!person?.online) return
    person.online = false
    person.own.lost()
    for (const other of this.others(id)) this.seat(other, id, false)
    this.after(forMs, () => {
      if (person.closedAt !== null) return
      person.online = true
      // Like a page: with a state that is not the current one it asks to be let in, and sends in the old one until then.
      const again = person.own.needsNewKey() || person.state !== this.state
      this.connected(person, !again)
      for (const other of this.others(id)) this.seat(other, id, true)
      if (again) this.letIn(person)
    })
  }

  run(ms: number, everySecond: () => void = () => undefined) {
    for (const end = this.now + ms; this.now < end;) {
      this.now += SECOND
      for (const due of this.later.filter(item => item.at <= this.now)) {
        this.later.splice(this.later.indexOf(due), 1)
        due.run()
      }
      everySecond()
      this.lead()
      if (this.lie.endsWith('again and again') && this.now % (10 * MINUTE) === 0) this.putOut()
      for (const person of this.open()) this.live(person)
      for (const person of this.people.values()) if (person.closedAt === null) this.judge(person)
    }
  }

  open(): Person[] {
    return [...this.people.values()].filter(person => person.online)
  }

  private live(person: Person) {
    if (this.now % (5 * SECOND) === 0) this.deliver(person, () => person.own.answered(this.now))
    if ((this.now - person.phase) % (30 * SECOND) !== 0 || !person.state) return
    const { epoch, leaves } = person.state
    if (person.own.takeBeat()) {
      const { signer } = leaves.get(person.id) as Leaf
      const sentAt = this.now
      for (const other of this.others(person.id)) this.deliver(other, () => other.own.heard(person.id, signer, epoch, sentAt))
    }
    const overdue = person.own.toRemove(person === this.leader())
    if (overdue.length > 0) this.commit(person, { removes: overdue })
  }

  private leader(): Person | undefined {
    return this.open().find(person => person.state?.epoch === this.state.epoch)
  }

  /** Whoever leads removes who is not listed any more, and renews the keys that are due. */
  private lead() {
    const leader = this.leader()
    if (!leader) return
    const removes = [...this.state.leaves.keys()].filter(id => id !== leader.id && !leader.here.has(id) && this.people.get(id)?.closedAt !== null)
    const renews = this.open().filter(person => person.state === this.state && this.now >= person.renewAt).map(person => person.id)
    if (removes.length > 0) this.commit(leader, { removes })
    for (const id of renews) this.commit(leader, { renews: [id] })
    for (const person of this.open()) {
      if (person.state?.epoch === this.state.epoch) person.stuckSince = null
      else if (this.now - (person.stuckSince ??= this.now) > MINUTE) this.letIn(person)
    }
  }

  // The group.

  private letIn(person: Person) {
    const by = this.leader() ?? person
    this.commit(by, { adds: [person.id] })
  }

  private commit(by: Person, { adds = [], removes = [], renews = [] }: { adds?: string[], removes?: string[], renews?: string[] }) {
    if (this.refuses(by, removes, renews)) return
    const base = this.state
    const leaves = new Map(base.leaves)
    for (const id of removes) leaves.delete(id)
    for (const id of adds) leaves.set(id, { signer: `leaf ${++this.keys}`, key: `key ${++this.keys}` })
    for (const id of [by.id, ...renews]) leaves.set(id, { signer: (leaves.get(id) as Leaf).signer, key: `key ${++this.keys}` })
    const next = this.state = { epoch: base.epoch + 1, leaves }
    for (const person of this.people.values()) {
      if (person.closedAt !== null) continue
      if (adds.includes(person.id)) this.enter(person, next)
      else if (person === by) this.follow(person, next, renews)
      else if (removes.includes(person.id)) {
        person.state = null
        person.own.drop()
      }
      else this.deliver(person, () => { if (person.state === base) this.follow(person, next, renews) })
    }
  }

  private refuses(by: Person, removes: string[], renews: string[]): boolean {
    if (this.lie === 'refuses one renewal') return by.id === this.target || renews.includes(this.target)
    if (this.lie === 'anything') return this.random() < 0.15
    return this.lie !== 'none' && removes.includes(this.target)
  }

  private enter(person: Person, state: State) {
    person.state = state
    person.renewAt = this.now + (28 + 4 * this.random()) * MINUTE
    person.own.enter(state.epoch, state.leaves)
  }

  private follow(person: Person, state: State, renews: string[]) {
    person.state = state
    if (renews.includes(person.id) || this.leader() === person) person.renewAt = this.now + (28 + 4 * this.random()) * MINUTE
    person.own.follow(state.epoch, state.leaves)
  }

  // What the server says.

  private others(id: string): Person[] {
    return this.open().filter(person => person.id !== id)
  }

  private connected(person: Person, current = false) {
    person.here.clear()
    for (const other of this.open()) person.here.add(other.id)
    if (this.listsWhoLeft() && this.people.has(this.target)) person.here.add(this.target)
    person.own.room(person.here, this.now, current)
  }

  private listsWhoLeft(): boolean {
    return this.lie.startsWith('keeps listing who left')
  }

  /** Tells one member after the other that its state is over. It is let in again at once. */
  private putOut() {
    const open = this.open()
    const person = open[(this.now / (10 * MINUTE)) % open.length] as Person
    this.connected(person)
    this.letIn(person)
  }

  private seat(to: Person, id: string, connected: boolean) {
    const word = this.lie === 'anything' && this.random() < 0.12 ? !connected : connected
    this.deliver(to, () => {
      if (word) to.here.add(id)
      else to.here.delete(id)
      to.own.seat(id, word)
    })
  }

  private blink(id: string) {
    this.after(50 * SECOND, () => { for (const other of this.others(id)) this.seat(other, id, true) })
    this.after(51 * SECOND, () => {
      for (const other of this.others(id)) this.seat(other, id, false)
      this.blink(id)
    })
  }

  private deliver(to: Person, run: () => void) {
    const read = () => { if (to.online) run() }
    const luck = this.lie === 'anything' ? this.random() : 1
    if (luck < 0.06) return
    if (luck < 0.26) this.after(this.random() * LATE_MS, read)
    else read()
    if (luck > 0.94 && luck < 1) this.after(this.random() * LATE_MS, read)
  }

  private after(ms: number, run: () => void) {
    this.later.push({ at: this.now + ms, run })
  }

  // What must hold, whatever the server says.

  private judge(person: Person) {
    const { own, state, here } = person
    const why = own.stop()
    if (!state) return
    person.heard(why === null, SECOND)
    // Without a connection only the time counts in which it still sends.
    if (why !== null && !person.online) return
    for (const { signer, key } of state.leaves.values()) if (person.keys.get(signer)?.key !== key) person.keys.set(signer, { key, at: this.now })
    const missing = [...state.leaves].filter(([id]) => id !== person.id && !here.has(id))
    for (const [, { signer }] of missing) person.missing.set(signer, (person.missing.get(signer) ?? 0) + SECOND)
    if (why !== null) {
      if (why !== 'apart') person.stopped ??= { at: this.now, why }
      return
    }
    for (const [id, { signer }] of state.leaves) this.judgeLeaf(person, id, signer)
  }

  private judgeLeaf(person: Person, id: string, signer: string) {
    const keyAge = this.now - (person.keys.get(signer)?.at as number)
    const rule = (name: string, ms: number, limit: number) => { if (ms > limit) this.broken.push(`${person.id} sends to ${id}: ${name} for ${ms / SECOND} s`) }
    if (id === person.id) return rule('own key not renewed', keyAge, OWN_KEY_MS)
    // This book notices a change up to a second after it.
    rule('not connected', person.missing.get(signer) ?? 0, MISSING_MS + SECOND)
    rule('key not renewed', keyAge, OTHER_KEY_MS)
    const closedAt = this.people.get(id)?.closedAt
    if (!closedAt) return
    person.wasted.set(signer, (person.wasted.get(signer) ?? 0) + SECOND)
    rule('gone', person.wasted.get(signer) as number, SILENT_MS + SECOND)
  }
}
