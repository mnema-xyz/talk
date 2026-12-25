// The turns and commits of a member's own page (doc/talk-lead.md, rules 3, 4 and 9). The others in these tests are real
// MLS members without rules, who follow what Ben makes; the test is the server.
import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { ABSENT_MS, ROTATE_MS } from './bounds'
import type { Held } from './groupFollow'
import { stateSecrets } from './groupKeys'
import { ANSWER_MS } from './groupLead'
import type { LineStep } from './groupLine'
import { named, RawMember } from './groupRaw.fixture'
import { anna, ben, cleo, commitIn, dora, group, said, Talk } from './groupTalk.fixture'
import { GUESTS_AFTER_MS, LEAD_ALONE_MS } from './groupWork'
import { REMOVE_KEY_MS } from './ownClock'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })
// The random moments are half of the longest ones.
beforeEach(() => { vi.spyOn(Math, 'random').mockReturnValue(0.5) })
afterEach(() => { vi.restoreAllMocks() })

const SPREAD_MS = 250
const erik = fixtureId(5)
const heldBy = (talk: Talk) => (talk.line as unknown as { held: Held | null }).held
const membersOf = (member: RawMember) => [...new Set(member.state.ratchetTree.flatMap(node => node && 'leaf' in node ? [new TextDecoder().decode((node.leaf.credential as { identity: Uint8Array }).identity)] : []))].sort()

/** Somebody waits with a package. */
async function waits(talk: Talk, id: string, seat = {}) {
  const member = await RawMember.open(id, group)
  return { member, step: await talk.seat(id, { package: member.package, ...seat }) }
}

/** Every other member of the group holds the state Ben holds. */
async function expectTogether(talk: Talk, ...others: RawMember[]) {
  for (const member of others) expect(await member.proof()).toBe(heldBy(talk)?.claim.proof)
}

/** Time passes, and everybody but `silent` is heard. The steps of Ben's page, the last one last. */
async function goesBy(talk: Talk, ms: number, silent: string[] = []): Promise<LineStep[]> {
  const steps: LineStep[] = []
  for (let left = ms; left > 0; left -= 60_000) {
    steps.push(await talk.passes(Math.min(left, 60_000)))
    for (const other of [talk.lead, ...talk.members.values()]) {
      if (!silent.includes(other.id)) steps.push(await talk.says('media_beat', { user_id: other.id, heartbeat: await other.beat(talk.now) }))
    }
  }
  return steps
}

describe('the lead', () => {
  it('lets in at once whoever waits, and all are in the same state', async () => {
    const talk = await Talk.together()
    await talk.leads()
    const { member, step } = await waits(talk, cleo)
    expect(commitIn(step)).toMatchObject({ base: { number: 2 }, adds: await named([{ id: cleo, package: member.package }]) })
    expect(commitIn(step).removes).toBeUndefined()
    const taken = await talk.accepts(step, [talk.lead, member])
    expect(taken).toMatchObject({ out: [], wakeAt: null, keys: { entered: false, soft: true, verification: { members: [anna, ben, cleo] } } })
    await expectTogether(talk, talk.lead, member)
    expect(talk.line.clock.stop()).toBeNull()
  })

  it('replaces the old key of a member that comes back', async () => {
    const talk = await Talk.together(cleo, dora)
    await talk.leads()
    const { member, step } = await waits(talk, cleo, { old_key: true })
    expect(commitIn(step).removes).toEqual([cleo])
    talk.members.delete(cleo)
    expect((await talk.accepts(step, [talk.lead, talk.members.get(dora) as RawMember, member])).keys?.soft).toBe(false)
    await expectTogether(talk, talk.lead, member)
    expect(membersOf(talk.lead)).toEqual([anna, ben, cleo, dora])
  })

  it.each([['left', { status: 'gone' as const }], ['dropped without the state', { status: 'held' as const, old_key: true }]])('takes out at once whoever %s', async (_, seat) => {
    const talk = await Talk.together(cleo, dora)
    await talk.leads()
    const step = await talk.seat(cleo, seat)
    expect(commitIn(step).removes).toEqual([cleo])
    talk.members.delete(cleo)
    expect((await talk.accepts(step)).keys?.soft).toBe(false)
    expect(membersOf(talk.lead)).toEqual([anna, ben, dora])
  })

  it('leaves alone whoever dropped and may still come back', async () => {
    const talk = await Talk.together(cleo)
    await talk.leads()
    expect((await talk.seat(cleo, { status: 'held' })).out).toEqual([])
    expect((await talk.passes(60_000)).out).toEqual([])
  })

  it('waits 20 seconds for a member that is here with an old key to ask, and no longer', async () => {
    const talk = await Talk.together(cleo)
    await talk.leads()
    expect(await talk.seat(cleo, { old_key: true })).toEqual({ out: [], wakeAt: talk.now + 20_000 })
    expect((await talk.passes(19_999)).out).toEqual([])
    const step = await talk.passes(1)
    expect(commitIn(step).removes).toEqual([cleo])
    talk.members.clear()
    await talk.accepts(step)
    expect(membersOf(talk.lead)).toEqual([anna, ben])
  })

  it('takes up the renewals that were proposed, and their members go on with the new key', async () => {
    const talk = await Talk.together(cleo, dora)
    await talk.leads()
    const [first, second] = [talk.members.get(cleo) as RawMember, talk.members.get(dora) as RawMember]
    const proposal = await first.propose()
    for (const other of [talk.lead, second]) await other.take(proposal)
    const before = heldBy(talk)?.leaves.get(cleo)?.key
    const step = await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal })
    expect(commitIn(step)).toMatchObject({ renews: [cleo] })
    await talk.accepts(step)
    await expectTogether(talk, talk.lead, first, second)
    expect(heldBy(talk)?.leaves.get(cleo)?.key).not.toBe(before)
  })

  it('does all the work there is in one commit', async () => {
    const talk = await Talk.together(cleo, dora)
    const proposal = await talk.members.get(dora)?.propose() as string
    await talk.lead.take(proposal)
    await talk.says('media_proposal', { user_id: dora, number: talk.number, proposal })
    await talk.seat(cleo, { status: 'gone' })
    talk.members.delete(cleo)
    const { member } = await waits(talk, erik)
    const step = await talk.leads()
    expect(commitIn(step)).toMatchObject({ adds: [{ user_id: erik }], removes: [cleo], renews: [dora] })
    await talk.accepts(step, [talk.lead, talk.members.get(dora) as RawMember, member])
    await expectTogether(talk, talk.lead, member)
  })

  it('renews its own key after half an hour with a commit of its own, and no sooner', async () => {
    const talk = await Talk.together()
    await talk.leads()
    expect((await goesBy(talk, ROTATE_MS - 1)).flatMap(said)).toEqual([])
    const step = await talk.passes(1)
    const commit = commitIn(step)
    expect([commit.adds, commit.removes, commit.renews]).toEqual([undefined, undefined, undefined])
    const before = heldBy(talk)?.leaves.get(ben)?.key
    await talk.accepts(step)
    await expectTogether(talk, talk.lead)
    expect(heldBy(talk)?.leaves.get(ben)?.key).not.toBe(before)
    expect((await goesBy(talk, 5 * 60_000)).flatMap(said)).toEqual([])
  })

  it('does not renew the key of a member that does not hold the state any more', async () => {
    const talk = await Talk.together(cleo)
    const proposal = await talk.members.get(cleo)?.propose() as string
    await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal })
    await talk.seat(cleo, { old_key: true })
    expect((await talk.leads()).out).toEqual([])
  })

  it('makes one commit at a time, and the next one with what came meanwhile', async () => {
    const talk = await Talk.together()
    await talk.leads()
    const first = await waits(talk, cleo)
    const second = await waits(talk, dora)
    expect(second.step.out).toEqual([])
    expect(commitIn(await talk.accepts(first.step, [talk.lead, first.member])).adds).toMatchObject([{ user_id: dora }])
  })

  it('lets in 20 at once and the others with the next commit', async () => {
    const talk = await Talk.together()
    const members = await Promise.all(Array.from({ length: 23 }, (_, i) => RawMember.open(fixtureId(20 + i), group)))
    for (const member of members) await talk.seat(member.id, { package: member.package })
    const step = await talk.leads()
    expect(commitIn(step).adds).toHaveLength(20)
    const next = await talk.accepts(step, [talk.lead, ...members.slice(0, 20)])
    expect(commitIn(next).adds).toHaveLength(3)
    await talk.accepts(next, [talk.lead, ...members])
    await expectTogether(talk, talk.lead, ...members)
  })
})

describe('founding a group', () => {
  /** Ben is told that there is no group, and who leads. */
  async function without(leader: string, ...waiting: string[]) {
    const talk = await Talk.open()
    talk.number = 0
    talk.leader = leader
    talk.seats = []
    const members = await Promise.all(waiting.map(id => RawMember.open(id, group)))
    talk.seats = members.map(member => ({ user_id: member.id, status: 'here', package: member.package }))
    return { talk, members, step: (await talk.enters()).step }
  }

  it('is the task of the lead, who lets in whoever waits', async () => {
    const { talk, members, step } = await without(ben, cleo, dora)
    expect(commitIn(step)).toMatchObject({ base: null, adds: [{ user_id: cleo }, { user_id: dora }] })
    expect(commitIn(step).commit).toBeUndefined()
    const taken = await talk.accepts(step, members)
    expect(taken).toMatchObject({ out: [], keys: { entered: true, soft: false } })
    await expectTogether(talk, ...members)
    expect(talk.line.clock.stop()).toBeNull()
  })

  it('goes without anybody else', async () => {
    const { talk, step } = await without(ben)
    expect(commitIn(step)).toEqual({ base: null, next: expect.any(String) as string })
    expect((await talk.accepts(step, [])).keys).toMatchObject({ entered: true, verification: { members: [ben] } })
  })

  it('is left to the lead for 5 seconds and a moment', async () => {
    const { talk, step } = await without(cleo, cleo)
    expect(step).toEqual({ out: [], wakeAt: talk.now + LEAD_ALONE_MS + SPREAD_MS })
    expect(commitIn(await talk.passes(LEAD_ALONE_MS + SPREAD_MS))).toMatchObject({ base: null, adds: [{ user_id: cleo }] })
  })

  it('goes on whatever else the server says before it answers, as after a restart, when all come back at once', async () => {
    const { talk, members, step } = await without(ben, cleo)
    const late = await RawMember.open(dora, group)
    expect(await talk.sits(late)).toEqual({ out: [], wakeAt: talk.now + ANSWER_MS })
    expect((await talk.seat(ben, { package: 'AAAA' })).out).toEqual([])
    expect((await talk.says('media_later', { wait_ms: 3000 })).out).toEqual([])
    expect((await talk.says('media_lead', { number: 0, lead: cleo })).out).toEqual([])
    const taken = await talk.accepts(step, members)
    expect(taken.keys).toMatchObject({ entered: true })
    // And the one who came meanwhile is let in next.
    await talk.accepts(taken, [...members, late])
    await expectTogether(talk, ...members, late)
  })

  it.each([10, 40])('takes one message, also when %i others come back before the server answers', async (count) => {
    const { talk, step } = await without(ben)
    for (let i = 0; i < count; i++) expect((await waits(talk, fixtureId(100 + i))).step.out).toEqual([])
    const taken = await talk.accepts(step, [])
    expect(commitIn(taken).adds).toHaveLength(Math.min(count, 20))
  })

  it.each([
    ['another state', () => ({ name: 'AAAA' })],
    ['a commit that starts from a state', () => ({ base: 7, name: 'AAAA' })],
  ])('leads nowhere when the server names %s, and does not hold up what comes next', async (_what, spoil) => {
    const { talk, step } = await without(ben, cleo)
    const after = await talk.accepts(step, [], spoil())
    expect(said(after)).toEqual(['media_offer'])
    expect(after.keys).toBeUndefined()
  })

  it('leads nowhere when somebody else let the founder in meanwhile', async () => {
    const { talk, step } = await without(ben, cleo)
    const own = talk.seats.find(seat => seat.user_id === ben)?.package as string
    talk.leader = anna
    talk.number = 1
    await talk.says('media_lead', talk.place)
    expect(said(await talk.commits({ adds: [{ id: ben, package: own }] }))).toEqual(['media_proof'])
    expect(said(await talk.accepts(step, []))).toEqual(['media_offer'])
  })

  it('asks to be let in, and does not wait for its own commit, when somebody else was first', async () => {
    const { talk, step } = await without(ben, cleo)
    talk.number = 5
    talk.leader = cleo
    expect((await talk.says('media_seat', { user_id: ben, status: 'here', ...talk.place })).out).toEqual([])
    expect(said(await talk.refuses(step, 'not_current'))).toEqual(['media_offer'])
  })
})

describe('whoever does not lead', () => {
  it('does a piece of work after 5 seconds and a moment', async () => {
    const talk = await Talk.together()
    const { step } = await waits(talk, cleo)
    expect(step).toEqual({ out: [], wakeAt: talk.now + LEAD_ALONE_MS + SPREAD_MS })
    expect((await talk.passes(LEAD_ALONE_MS + SPREAD_MS - 1)).out).toEqual([])
    expect(commitIn(await talk.passes(1)).adds).toMatchObject([{ user_id: cleo }])
  })

  it('comes 5 seconds later for a guest', async () => {
    const talk = await Talk.together()
    await talk.seat(ben, { guest: true })
    const { step } = await waits(talk, cleo)
    expect(step).toEqual({ out: [], wakeAt: talk.now + GUESTS_AFTER_MS + SPREAD_MS })
    expect((await talk.passes(GUESTS_AFTER_MS + SPREAD_MS - 1)).out).toEqual([])
    expect(commitIn(await talk.passes(1))).toMatchObject({ adds: [{ user_id: cleo }] })
  })

  it('leaves out a package that is younger, whatever else is to do', async () => {
    const talk = await Talk.together(cleo)
    await talk.seat(cleo, { status: 'gone' })
    await talk.passes(1000)
    await waits(talk, dora)
    const commit = commitIn(await talk.passes(LEAD_ALONE_MS - 1000 + SPREAD_MS))
    expect(commit.removes).toEqual([cleo])
    expect(commit.adds).toBeUndefined()
  })

  it('starts anew with each package of a member', async () => {
    const talk = await Talk.together()
    await waits(talk, cleo)
    await talk.passes(4000)
    await waits(talk, cleo)
    expect((await talk.passes(4000)).out).toEqual([])
    expect(commitIn(await talk.passes(1000 + SPREAD_MS)).adds).toMatchObject([{ user_id: cleo }])
  })

  it('counts one time for an old key, however often its member comes and goes', async () => {
    const talk = await Talk.together(cleo)
    for (let i = 0; i < 3; i++) {
      await talk.seat(cleo, { status: 'gone' })
      await talk.passes(1000)
      expect((await talk.seat(cleo, { old_key: true })).out).toEqual([])
      await talk.passes(1000)
    }
    expect(commitIn(await talk.seat(cleo, { status: 'gone' })).removes).toEqual([cleo])
  })

  it('counts anew once the member held the state again', async () => {
    const talk = await Talk.together(cleo)
    await talk.seat(cleo, { status: 'gone' })
    await talk.passes(4000)
    await talk.seat(cleo, {})
    await talk.seat(cleo, { status: 'gone' })
    expect((await talk.passes(4000)).out).toEqual([])
  })

  it('takes out who is here with an old key and never asks, 20 seconds and a moment later', async () => {
    const talk = await Talk.together(cleo)
    expect((await talk.seat(cleo, { old_key: true })).wakeAt).toBe(talk.now + 20_000 + SPREAD_MS)
    expect(commitIn(await talk.passes(20_000 + SPREAD_MS)).removes).toEqual([cleo])
  })

  it('does only what is due, and the rest when its time has come', async () => {
    const talk = await Talk.together(cleo, dora)
    await talk.seat(cleo, { status: 'gone' })
    await talk.passes(1000)
    await talk.seat(dora, { status: 'gone' })
    const step = await talk.passes(LEAD_ALONE_MS - 1000 + SPREAD_MS)
    expect(commitIn(step).removes).toEqual([cleo])
    expect((await talk.refuses(step, 'not_lead')).wakeAt).toBe(talk.now + 1000)
    expect(commitIn(await talk.passes(1000)).removes).toEqual([cleo, dora])
  })

  it('goes on counting how long a member waits for the renewal of its key, whatever is committed meanwhile', async () => {
    const talk = await Talk.together(cleo, dora)
    const member = talk.members.get(cleo) as RawMember
    const proposes = async () => talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal: await member.propose() })
    await proposes()
    await talk.passes(3000)
    // Anna leads, and leaves Cleo out.
    const { commit } = await talk.lead.commit()
    member.forget()
    await member.take(commit)
    talk.number += 1
    await talk.rename()
    expect(said(await talk.says('media_commit', { by: anna, base: talk.number - 1, name: talk.name, commit, ...talk.place }))).toEqual(['media_proof'])
    expect((await proposes()).wakeAt).toBe(talk.now + LEAD_ALONE_MS - 3000 + SPREAD_MS)
    expect(commitIn(await talk.passes(LEAD_ALONE_MS - 3000 + SPREAD_MS)).renews).toEqual([cleo])
  })

  it('leaves the work to whoever was faster', async () => {
    const talk = await Talk.together()
    const { member } = await waits(talk, cleo)
    await talk.commits({ adds: [{ id: cleo, package: member.package }] })
    expect(await talk.passes(60_000)).toEqual({ out: [], wakeAt: null })
  })

  it('waits up to 0.02 seconds longer for each member of a large Talk', async () => {
    const talk = await Talk.together()
    for (let i = 0; i < 97; i++) await talk.seat(fixtureId(20 + i), {})
    expect((await waits(talk, cleo)).step.wakeAt).toBe(talk.now + LEAD_ALONE_MS + 1000)
  })

  it('does nothing while it does not hold the state', async () => {
    const talk = await Talk.open()
    await talk.enters()
    await waits(talk, cleo)
    expect((await talk.passes(60_000)).out).toEqual([])
  })
})

describe('the renewal of its own key while somebody else leads', () => {
  async function proposes(...others: string[]) {
    const talk = await Talk.together(...others)
    const out = (await goesBy(talk, ROTATE_MS)).flatMap(step => step.out)
    expect(out.map(({ type }) => type)).toEqual(['media_propose'])
    return { talk, proposal: (out[0]?.body as { proposal: string }).proposal }
  }

  it('is proposed after half an hour, once in a state', async () => {
    const { talk } = await proposes()
    expect((await talk.passes(1000)).out).toEqual([])
    expect((await waits(talk, cleo)).step.out).toEqual([])
  })

  it('goes on with the new key when a commit takes it up', async () => {
    const { talk, proposal } = await proposes(cleo)
    const before = heldBy(talk)?.leaves.get(ben)?.key
    for (const member of [talk.lead, talk.members.get(cleo) as RawMember]) await member.take(proposal)
    expect(said(await talk.commits({}, { renews: [ben] }))).toEqual(['media_proof'])
    expect(heldBy(talk)?.leaves.get(ben)?.key).not.toBe(before)
    expect(said(await talk.commits({}))).toEqual(['media_proof'])
    await expectTogether(talk, talk.lead)
    expect((await goesBy(talk, 5 * 60_000)).flatMap(said)).toEqual([])
  })

  it('goes on with the old key when a commit does not, and proposes again', async () => {
    const { talk, proposal } = await proposes()
    const step = await talk.commits({})
    expect(said(step)).toEqual(['media_proof', 'media_propose'])
    expect((step.out[1]?.body as { proposal: string }).proposal).not.toBe(proposal)
    await expectTogether(talk, talk.lead)
  })

  it('proposes the same once more after its connection dropped: a commit on its way may use it', async () => {
    const { talk, proposal } = await proposes()
    await talk.line.lost()
    const { step } = await talk.enters()
    expect(step.out).toContainEqual({ type: 'media_propose', body: { number: talk.number, proposal } })
    await talk.lead.take(proposal)
    expect(said(await talk.commits({}, { renews: [ben] }))).toEqual(['media_proof'])
  })

  it('is a commit of its own when it leads by then', async () => {
    const { talk } = await proposes()
    expect(commitIn(await talk.leads()).renews).toBeUndefined()
  })
})

describe('a member that is connected and still has to go', () => {
  /** The server takes Cleo for connected, and the pages hear nothing of her. */
  async function silentFor(ms: number, ...others: string[]) {
    const talk = await Talk.together(cleo, ...others)
    await goesBy(talk, ms, [cleo])
    return talk
  }

  it('because nobody heard it for 20 minutes: the lead takes it out first', async () => {
    const talk = await silentFor(ABSENT_MS)
    await talk.leads()
    expect(commitIn(await talk.passes(1)).removes).toEqual([cleo])
  })

  it('and the others a minute, 5 seconds and a moment later', async () => {
    const talk = await silentFor(ABSENT_MS)
    expect((await talk.passes(60_000)).out).toEqual([])
    expect((await talk.passes(1)).out).toEqual([])
    expect(commitIn(await talk.passes(LEAD_ALONE_MS + SPREAD_MS)).removes).toEqual([cleo])
  })

  it('because it does not renew its key for 42 minutes, although it is heard', async () => {
    const talk = await Talk.together(cleo)
    await talk.leads()
    for (const left of [ROTATE_MS, REMOVE_KEY_MS - ROTATE_MS - 1]) {
      const step = (await goesBy(talk, left)).find(({ out }) => out.length > 0)
      if (step) await talk.accepts(step) // the lead renews its own
    }
    expect(commitIn(await talk.passes(1)).removes).toHaveLength(1)
  })

  it('is left alone for a minute when the server knows better, and other work goes on', async () => {
    const talk = await silentFor(ABSENT_MS, dora)
    await talk.leads()
    const step = await talk.passes(1)
    expect((await talk.refuses(step, 'still_here')).out).toEqual([])
    const next = await talk.seat(dora, { status: 'gone' })
    expect(commitIn(next).removes).toEqual([dora])
    talk.members.delete(dora)
    await talk.accepts(next)
    expect((await talk.passes(59_999)).out).toEqual([])
    expect(commitIn(await talk.passes(1)).removes).toEqual([cleo])
  })
})

describe('a commit that is not taken', () => {
  async function refused(reason: string) {
    const talk = await Talk.together(cleo)
    await talk.leads()
    const step = await talk.seat(cleo, { status: 'gone' })
    return { talk, sent: commitIn(step), after: await talk.refuses(step, reason) }
  }

  it('is not sent again before time has passed', async () => {
    const { talk, after } = await refused('not_lead')
    expect(after).toEqual({ out: [], wakeAt: talk.now + LEAD_ALONE_MS })
    expect((await talk.says('media_lead', talk.place)).out).toEqual([])
    expect(commitIn(await talk.passes(LEAD_ALONE_MS)).removes).toEqual([cleo])
  })

  it('is sent again at once by who leads now', async () => {
    const talk = await Talk.together(cleo)
    await talk.seat(cleo, { status: 'gone' })
    const step = await talk.passes(LEAD_ALONE_MS + SPREAD_MS)
    expect((await talk.refuses(step, 'not_lead')).out).toEqual([])
    expect(commitIn(await talk.leads()).removes).toEqual([cleo])
  })

  it('is not turned into a proposal when it was to renew the key of the lead', async () => {
    const talk = await Talk.together()
    await talk.leads()
    await goesBy(talk, ROTATE_MS - 1)
    expect((await talk.refuses(await talk.passes(1), 'nothing_to_do')).out).toEqual([])
  })

  it('is followed at once by another one when something changed', async () => {
    const { talk } = await refused('malformed')
    expect(commitIn((await waits(talk, dora)).step)).toMatchObject({ adds: [{ user_id: dora }], removes: [cleo] })
  })

  it('leaves the member in its state, with all its secrets, and forgets those of the state that was not to be', async () => {
    const talk = await Talk.together(cleo)
    await talk.leads()
    const step = await talk.seat(cleo, { status: 'gone' })
    const state = (talk.line as unknown as { leading: { sent: { state: Held['state'] } } }).leading.sent.state
    await talk.refuses(step, 'malformed')
    expect(state.keySchedule.exporterSecret.every(byte => byte === 0)).toBe(true)
    expect(stateSecrets(heldBy(talk)?.state as Held['state']).every(secret => secret.some(byte => byte !== 0))).toBe(true)
    talk.leader = anna
    expect(said(await talk.commits({ removes: [cleo] }))).toEqual(['media_proof'])
  })

  it('from the current state means that it was away for too long: it asks with a new package', async () => {
    const { after } = await refused('not_current')
    expect(said(after)).toEqual(['media_offer'])
    expect(after.keys).toBeUndefined()
  })

  it('because another one was faster is no reason to ask', async () => {
    const talk = await Talk.together(cleo)
    await talk.leads()
    const step = await talk.seat(cleo, { status: 'gone' })
    talk.leader = anna
    expect(said(await talk.commits({ removes: [cleo] }))).toEqual(['media_proof'])
    expect((await talk.refuses(step, 'not_current')).out).toEqual([])
    expect(talk.line.clock.stop()).toBeNull()
  })

  it('without any answer for 10 seconds is a reason to connect again', async () => {
    const talk = await Talk.together(cleo)
    await talk.leads()
    expect((await talk.seat(cleo, { status: 'gone' })).wakeAt).toBe(talk.now + ANSWER_MS)
    expect((await talk.passes(ANSWER_MS - 1)).reconnect).toBeUndefined()
    expect(await talk.passes(1)).toEqual({ out: [], reconnect: true, wakeAt: null })
    expect(commitIn((await talk.enters()).step).removes).toEqual([cleo])
  })

  it('is not taken for the answer to another one', async () => {
    const talk = await Talk.together(cleo)
    await talk.leads()
    await talk.seat(cleo, { status: 'gone' })
    await talk.says('media_refused', { next: 'AAAA', reason: 'not_lead', ...talk.place })
    expect((await talk.passes(ANSWER_MS - 1)).out).toEqual([])
  })
})

describe('a commit of its own that the server took', () => {
  const working = async () => {
    const talk = await Talk.together(cleo)
    await talk.leads()
    return { talk, step: await talk.seat(cleo, { status: 'gone' }) }
  }

  it('leads nowhere when the server names another state: it gives up its state and asks', async () => {
    const { talk, step } = await working()
    const after = await talk.accepts(step, [], { name: 'AAAA' })
    expect(said(after)).toEqual(['media_offer'])
    expect(after.keys).toBeNull()
  })

  it('stops sending under the old key at once after a removal, also when the server does not repeat that there was one', async () => {
    const { talk, step } = await working()
    expect((await talk.accepts(step, [], { removes: [] })).keys?.soft).toBe(false)
  })

  it('leads nowhere when it followed another one meanwhile', async () => {
    const { talk, step } = await working()
    talk.leader = anna
    expect(said(await talk.commits({ removes: [cleo] }))).toEqual(['media_proof'])
    const after = await talk.accepts(step, [])
    expect(said(after)).toEqual(['media_offer'])
    expect(after.keys).toBeNull()
  })

  it('counts for nothing when it made none', async () => {
    const talk = await Talk.together(cleo)
    const after: LineStep = await talk.says('media_commit', { by: ben, base: talk.number, name: talk.name, ...talk.place, number: talk.number + 1 })
    expect(said(after)).toEqual(['media_offer'])
  })

  it('while its connection was gone is one it does not hold: it waits to be let in, and goes on sending', async () => {
    const { talk, step } = await working()
    await talk.line.lost()
    talk.number += 1
    await talk.rename(commitIn(step).next)
    const { step: back } = await talk.enters()
    expect(back.out).toEqual([])
    expect(back.keys).toBeUndefined()
    expect(talk.line.clock.stop()).toBeNull()
  })

  it('and one that was not taken by then is made again', async () => {
    const { talk } = await working()
    await talk.line.lost()
    expect(commitIn((await talk.enters()).step).removes).toEqual([cleo])
  })
})
