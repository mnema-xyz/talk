// The stories the Go rules wrote down (internal/ws/groupline/testdata/stories), told to a real member of the web app.
// Each member of a story is played once by the code, up to the first commit or proposal of its own; the others are
// played by RawMember. The plain words in the files are replaced by real MLS messages, proofs and names.
import { webcrypto } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { mediaGroupId } from './bounds'
import { GroupLine, type LineStep } from './groupLine'
import { nameOf, RawMember } from './groupRaw.fixture'
import { packageIdOf } from './groupNames'
import { fromBase64, type Add, type Claim, type PageMessage } from './lineMessages'

const dir = join(import.meta.dirname, '..', '..', '..', '..', 'internal/ws/groupline/testdata/stories')
const channel = fixtureId(9)

interface Body { state?: Claim | null, package?: string, next?: string, base?: Claim | null, adds?: Add[], removes?: string[], renews?: string[], proposal?: string, name?: string, number?: number, commit?: string, welcome?: string }
interface Out { to: string[], type: string, body: Body }
interface Step { at_ms: number, what: string, page?: string, type?: string, body?: Body, out: Out[] }
interface Story { about: string, users: Record<string, string>, steps: Step[] }

/** The word of a package stands behind its header and its three keys (grouplinetest.KeyPackage). */
const PACKAGE_KEYS_END = 8 + 3 * 33

const files = readdirSync(dir)
const story = (file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8')) as Story
const leads = (step: Step) => step.type === 'media_commit' || step.type === 'media_propose'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

class Player {
  private now = 0
  private n = 0
  private line: GroupLine | null = null
  private readonly raw = new Map<string, RawMember>()
  /** A word of the story, and what it stands for now. */
  private readonly real = new Map<string, string>()
  /** The packages by their names. */
  private readonly packages = new Map<string, string>()
  private readonly said: PageMessage[] = []
  readonly checked: string[] = []

  constructor(private readonly told: Story, private readonly subject: string) {}

  async play() {
    const { steps } = this.told
    for (const [at, step] of steps.entries()) {
      if (step.page === this.subject && leads(step)) return
      this.now = step.at_ms
      if (this.n > 0) this.line?.clock.answered(this.now)
      if (step.page === this.subject) await this.mine(step)
      else if (step.page) await this.theirs(step.page, step)
      const next = steps.slice(at + 1).find(later => later.page === this.subject)
      for (const out of step.out) await this.deliver(out, next?.type === 'media_complain')
    }
    // Some stories end before the last proof, or before a member that needs it asks to be let in. Nothing else was said.
    expect(this.said.filter(message => message.type === 'media_complain')).toEqual([])
    expect(this.said.length).toBeLessThanOrEqual(1)
  }

  private async mine(step: Step) {
    if (step.what === 'enter') return this.enter(step.body as Body)
    if (step.what === 'lost') {
      this.n = 0
      return this.line?.lost()
    }
    if (step.what === 'gone') return this.line?.close()
    if (step.type === 'media_offer') return this.offered(step.body?.package as string)
    while (this.said[0]?.type === 'media_offer') this.said.shift()
    expect(this.said.shift()).toEqual({ type: step.type, body: this.replace(step.body) })
    this.checked.push(step.type as string)
  }

  private async enter({ state, package: word }: Body) {
    // Without a state after it had one: the page was loaded again.
    if (!state || !this.line) this.line = await GroupLine.open(this.told.users[this.subject] as string, channel, { now: () => this.now, wall: () => this.now })
    this.said.length = this.n = 0
    const enter = await (this.line as GroupLine).enter()
    // A page that was away for too long gives its state up by itself, whatever a page in a story does.
    expect(enter.state).toEqual(this.line?.clock.needsNewKey() ? null : this.replace(state ?? null))
    await this.learn(word as string, enter.package)
  }

  /** The page asks by itself only when it does not wait. The story also asks without a reason: then the package stays. */
  private async offered(word: string) {
    const offer = this.said[0]?.type === 'media_offer' ? this.said.shift() : undefined
    const before = [...this.real].find(([key]) => Buffer.from(key, 'base64').subarray(PACKAGE_KEYS_END).toString() === `key package of ${this.subject}`)?.[1]
    if (offer?.type === 'media_offer') this.checked.push('media_offer')
    await this.learn(word, offer?.type === 'media_offer' ? offer.body.package : before as string)
  }

  private async learn(word: string, text: string) {
    const id = await packageIdOf(fromBase64(text) as Uint8Array)
    this.packages.set(id, text)
    this.real.set(word, text)
    this.real.set(await packageIdOf(fromBase64(word) as Uint8Array), id)
  }

  private async theirs(page: string, step: Step) {
    const body = step.body as Body
    if (step.what === 'enter') {
      const member = this.raw.get(page) ?? await RawMember.open(this.told.users[page] as string, mediaGroupId(channel) as Uint8Array)
      this.raw.set(page, member)
      await this.learn(body.package as string, await member.renewPackage())
    }
    const member = this.raw.get(page) as RawMember
    if (step.type === 'media_offer') await this.learn(body.package as string, await member.renewPackage())
    if (step.type === 'media_propose') this.real.set(body.proposal as string, await member.propose())
    // A refused commit leads nowhere.
    if (step.type === 'media_commit' && step.out[0]?.type === 'media_commit') await this.commit(member, step)
  }

  private async commit(member: RawMember, { body, out }: Step) {
    const { base, adds = [], removes = [], next } = body as Body
    if (!base) await member.found()
    const taken = out[0]?.body as Body
    let made = { commit: '', welcome: '' as string | undefined, proof: await member.proof() }
    if (base || adds.length > 0) made = await member.commit({ adds: adds.map(add => ({ id: add.user_id, package: this.packages.get(this.replace(add.package_id)) as string })), removes })
    this.real.set(next as string, made.proof)
    this.real.set(taken.name as string, await nameOf({ run: this.run(), number: taken.number as number, proof: made.proof }))
    for (const [word, text] of [['commit', made.commit], ['welcome', made.welcome]] as const) this.real.set(Buffer.from(word).toString('base64'), text ?? '')
  }

  private run(): string {
    return this.told.steps.flatMap(step => step.out).map(out => (out.body as { run?: string }).run).find(run => run) as string
  }

  private async deliver({ to, type, body }: Out, spoiled: boolean) {
    const real = this.replace(body)
    // The member that complains next got something it cannot follow.
    const sent = spoiled && real.commit ? { ...real, commit: real.commit.slice(8) } : real
    for (const page of to) {
      if (page === this.subject) this.hears(await (this.line as GroupLine).receive(type, ++this.n, sent))
      else await this.theyHear(this.raw.get(page) as RawMember, type, real)
    }
  }

  private async theyHear(member: RawMember, type: string, { proposal, commit, welcome }: Body) {
    if (type === 'media_proposal') await member.take(proposal as string)
    else if (type === 'media_commit' && welcome) await member.join(welcome)
    // Whoever does not hold the state before gets the commit too, and cannot use it.
    else if (type === 'media_commit' && commit) await member.take(commit).catch(() => undefined)
  }

  private hears(step: LineStep) {
    expect(step.reconnect).toBeUndefined()
    this.said.push(...step.out)
  }

  /** The body with the real thing in place of each word. */
  private replace<T>(value: T): T {
    if (typeof value === 'string') return (this.real.get(value) ?? value) as T
    if (Array.isArray(value)) return value.map(item => this.replace(item)) as T
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.replace(item)])) as T
    return value
  }
}

describe.each(files)('the story %s', (file) => {
  const told = story(file)
  const pages = Object.keys(told.users).filter(page => told.steps.some(step => step.page === page && step.what === 'enter'))

  it.each(pages)('goes the same way with the web app as %s', async (page) => {
    const player = new Player(told, page)
    await player.play()
    const until = told.steps.findIndex(step => step.page === page && leads(step))
    const own = (until < 0 ? told.steps : told.steps.slice(0, until)).filter(step => step.page === page)
    // Everything the story lets this member say it did say, up to asking without a reason.
    for (const type of ['media_proof', 'media_complain']) expect(player.checked.filter(said => said === type)).toHaveLength(own.filter(step => step.type === type).length)
  })
})
