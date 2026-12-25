import { expect } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { mediaGroupId } from './bounds'
import { GroupLine, type LineStep } from './groupLine'
import { named, nameOf, RawMember, type Change, type Made } from './groupRaw.fixture'
import { toBase64, type ServerBodies } from './lineMessages'

export const [anna, ben, cleo, dora] = [fixtureId(1), fixtureId(2), fixtureId(3), fixtureId(4)] as const
export const channel = fixtureId(9)
export const group = mediaGroupId(channel) as Uint8Array
export const RUN = toBase64(new Uint8Array(16).fill(1))
export const OTHER_RUN = toBase64(new Uint8Array(16).fill(2))

export type Taken = ServerBodies['media_commit']
type Seats = ServerBodies['media_room']['seats']

/** Ben's page. Anna leads unless the test says that Ben does, and the test is the server. */
export class Talk {
  now = 10_000
  n = 0
  number = 1
  run = RUN
  name = ''
  /** What somebody proposed, for a test that needs it twice. */
  proposal = ''
  /** The leaf key of a package that waits, for one who copies it. */
  waiting: Uint8Array = new Uint8Array()
  leader: string | null = anna
  seats: Seats = [{ user_id: anna, status: 'here' }]
  line!: GroupLine
  /** The others of `together`, who hold the state it ended in. */
  readonly members = new Map<string, RawMember>()
  readonly lead: RawMember

  private constructor(lead: RawMember) { this.lead = lead }

  static async open(): Promise<Talk> {
    const talk = new Talk(await RawMember.open(anna, group))
    await talk.lead.found()
    await talk.rename()
    talk.line = await GroupLine.open(ben, channel, { now: () => talk.now, wall: () => talk.now }) as GroupLine
    return talk
  }

  /** Ben is in, with whoever else is named. */
  static async together(...others: string[]): Promise<Talk> {
    const talk = await Talk.open()
    await talk.comes()
    if (others.length > 0) {
      const members = await Promise.all(others.map(id => RawMember.open(id, group)))
      for (const member of members) await talk.sits(member)
      let welcome = ''
      await talk.commits({ adds: members.map(member => ({ id: member.id, package: member.package })) }, {}, (made) => {
        welcome = made.welcome as string
        return {}
      })
      for (const member of members) {
        await member.join(welcome)
        talk.members.set(member.id, member)
      }
    }
    return talk
  }

  get place() { return { number: this.number, lead: this.leader } }

  async rename(proof?: string) {
    this.name = await nameOf({ run: this.run, number: this.number, proof: proof ?? await this.lead.proof() })
  }

  /** Ben connects and gets the room. */
  async enters() {
    this.n = 0
    const enter = await this.line.enter()
    const holds = enter.state && await nameOf(enter.state) === this.name
    this.seats = [...this.seats.filter(seat => seat.user_id !== ben), { user_id: ben, status: 'here', ...(holds ? {} : { package: enter.package }) }]
    return { enter, step: await this.room() }
  }

  room() {
    return this.says('media_room', { run: this.run, name: this.name, seats: this.seats, ...this.place })
  }

  /** Ben enters and Anna lets him in. */
  async comes(): Promise<LineStep> {
    const { enter } = await this.enters()
    return this.commits({ adds: [{ id: ben, package: enter.package }] })
  }

  async sits(member: RawMember): Promise<LineStep> {
    const seat = { user_id: member.id, status: 'here' as const, package: member.package }
    this.seats = [...this.seats.filter(({ user_id }) => user_id !== member.id), seat]
    return this.says('media_seat', { ...seat, ...this.place })
  }

  /** Anna commits, and the server passes it on, with what the test spoils. */
  async commits(change: Change, spoil: Partial<Taken> = {}, spoilMade: (made: Made) => Partial<Made> = () => ({})): Promise<LineStep> {
    let made = await this.lead.commit(change)
    made = { ...made, ...spoilMade(made) }
    const base = this.number
    this.number += 1
    this.seats = this.seats.map(seat => change.adds?.some(add => add.id === seat.user_id) ? { user_id: seat.user_id, status: seat.status } : seat)
    await this.rename(made.proof)
    const mine = change.adds?.some(add => add.id === ben)
    return this.says('media_commit', {
      by: anna, base, name: this.name, ...(mine ? { welcome: made.welcome } : { commit: made.commit }),
      adds: await named(change.adds ?? []), removes: change.removes ?? [], ...this.place, ...spoil,
    })
  }

  /** The server tells Ben that he leads now. */
  leads(): Promise<LineStep> {
    this.leader = ben
    return this.says('media_lead', this.place)
  }

  /** The server takes Ben's commit. Those who were in the group follow it, and whoever is let in joins; `spoil` is what it tells Ben instead. */
  async accepts(step: LineStep, others: RawMember[] = [this.lead, ...this.members.values()], spoil: Partial<Taken> = {}): Promise<LineStep> {
    const { base, commit, welcome, next, adds = [], removes = [], renews = [] } = commitIn(step)
    for (const member of others) {
      if (adds.some(add => add.user_id === member.id)) await member.join(welcome as string)
      else if (base && !removes.includes(member.id)) await member.take(commit as string)
    }
    const before = base ? this.number : 0
    this.number += 1
    this.leader = ben
    this.seats = this.seats.map(seat => adds.some(add => add.user_id === seat.user_id) ? { user_id: seat.user_id, status: seat.status } : seat)
    await this.rename(next)
    return this.says('media_commit', { by: ben, base: before, name: this.name, adds, removes, renews, ...this.place, ...spoil })
  }

  refuses(step: LineStep, reason: string): Promise<LineStep> {
    return this.says('media_refused', { next: commitIn(step).next, reason, ...this.place })
  }

  /** The seat of somebody else, as the server tells it. */
  async seat(id: string, seat: Partial<Seats[number]>): Promise<LineStep> {
    const next = { user_id: id, status: 'here' as const, ...seat }
    this.seats = [...this.seats.filter(({ user_id }) => user_id !== id), ...(next.status === 'gone' ? [] : [next])]
    return this.says('media_seat', { ...next, ...this.place })
  }

  /** Time passes, and the server answers Ben's pings. */
  async passes(ms: number): Promise<LineStep> {
    this.now += ms
    this.line.clock.answered(this.now)
    return this.line.act()
  }

  says(type: string, body: unknown): Promise<LineStep> {
    return this.line.receive(type, ++this.n, body)
  }

  /** What the line says and does later on, when nothing happens. */
  async wakes(step: LineStep): Promise<LineStep> {
    expect(step.wakeAt).not.toBeNull()
    this.now = step.wakeAt as number
    return this.line.act()
  }
}

export const said = (step: LineStep) => step.out.map(message => message.type)
export const COMPLAINS = ['media_complain', 'media_offer']

/** The commit a step sends. */
export function commitIn(step: LineStep) {
  const message = step.out.find(({ type }) => type === 'media_commit')
  if (message?.type !== 'media_commit') throw new Error(`expected a commit, not ${said(step).join()}`)
  return message.body
}
