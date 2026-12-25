import { webcrypto } from 'node:crypto'
import { defaultProposalTypes, type Proposal } from 'ts-mls'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { ABSENT_MS, mediaGroupId } from './bounds'
import type { Held } from './groupFollow'
import { ASK_MS, GroupLine, type LineStep } from './groupLine'
import type { OwnPackage } from './groupTree'
import { packageIdOf } from './groupNames'
import { credentialOf, named, RawMember, spoilingPathSecrets, type Made } from './groupRaw.fixture'
import { anna, ben, channel, cleo, COMPLAINS, dora, group, OTHER_RUN, RUN, said, Talk, type Taken } from './groupTalk.fixture'
import { fromBase64, toBase64 } from './lineMessages'
import { AWAY_MS, WORD_MS } from './ownClock'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

describe('following the line', () => {
  it('comes in with a welcome, proves the state and has its keys', async () => {
    const talk = await Talk.open()
    const step = await talk.comes()
    expect(step.out).toEqual([{ type: 'media_proof', body: { state: { run: RUN, number: 2, proof: await talk.lead.proof() } } }])
    expect(step.keys).toMatchObject({ epoch: 1, entered: true, soft: false, verification: { members: [anna, ben] } })
    expect(step.wakeAt).toBeNull()
    expect(talk.line.clock.stop()).toBeNull()
  })

  it('takes a commit that lets in, removes and renews, and proves the next state', async () => {
    const talk = await Talk.together(cleo, dora)
    const erik = await RawMember.open(fixtureId(5), group)
    await talk.sits(erik)
    const proposal = await talk.members.get(dora)?.propose() as string
    await talk.lead.take(proposal)
    await talk.says('media_proposal', { user_id: dora, number: 3, proposal })
    await talk.says('media_seat', { user_id: cleo, status: 'gone', ...talk.place })
    const step = await talk.commits({ removes: [cleo], adds: [{ id: erik.id, package: erik.package }] }, { renews: [dora] })
    expect(step.out).toEqual([{ type: 'media_proof', body: { state: { run: RUN, number: 4, proof: await talk.lead.proof() } } }])
    expect(step.keys).toMatchObject({ entered: false, soft: false, verification: { members: [anna, ben, dora, erik.id] } })
    expect((await talk.commits({})).keys).toMatchObject({ entered: false, soft: true })
  })

  it('passes over a commit from a state it does not hold while it waits', async () => {
    const talk = await Talk.open()
    await talk.enters()
    const step = await talk.commits({})
    expect(step).toEqual({ out: [], wakeAt: null })
    expect(talk.line.lead).toBe(anna)
  })

  it('asks to be let in when it missed a commit, and goes on sending in the old state meanwhile', async () => {
    const talk = await Talk.together()
    await talk.lead.commit()
    talk.number += 1
    const step = await talk.commits({})
    expect(said(step)).toEqual(['media_offer'])
    expect(step.keys).toBeUndefined()
    expect(talk.line.clock.stop()).toBeNull()
    talk.now += WORD_MS
    expect(talk.line.clock.stop()).toBe('apart')
  })

  it('asks without a complaint when it was removed, and sends nothing any more', async () => {
    const talk = await Talk.together(cleo)
    const step = await talk.commits({ removes: [ben] })
    expect(said(step)).toEqual(['media_offer'])
    expect(step.keys).toBeNull()
    expect(talk.line.clock.sendFor()).toBe(0)
  })
})

describe('a commit with a renewal, and what its maker did not see yet', () => {
  /** Cleo proposes, Anna takes it. Before her commit is there, something else happens. */
  async function meanwhile(happens: (talk: Talk, member: RawMember) => Promise<unknown>) {
    const talk = await Talk.together(cleo, dora)
    const member = talk.members.get(cleo) as RawMember
    const proposal = await member.propose()
    await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal })
    await talk.lead.take(proposal)
    await happens(talk, member)
    return talk.commits({}, { renews: [cleo] })
  }

  it.each<[string, (talk: Talk, member: RawMember) => Promise<unknown>]>([
    ['its connection drops', talk => talk.says('media_seat', { user_id: cleo, status: 'held', ...talk.place })],
    ['it leaves', talk => talk.says('media_seat', { user_id: cleo, status: 'gone', ...talk.place })],
    ['it proposes a second time', async (talk, member) => talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal: await member.propose() })],
    ['it proposes something unreadable', talk => talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal: 'AAAA' })],
    ['I connect again', async (talk) => {
      await talk.line.lost()
      await talk.enters()
    }],
  ])('follows it although %s', async (_, happens) => {
    expect(said(await meanwhile(happens))).toEqual(['media_proof'])
  })

  it('knows only the first renewal of a member in a state, as the server does', async () => {
    const talk = await Talk.together(cleo)
    const member = talk.members.get(cleo) as RawMember
    const [first, second] = [await member.propose(), await member.propose()]
    for (const proposal of [first, second]) await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal })
    await talk.lead.take(second)
    expect(said(await talk.commits({}, { renews: [cleo] }))).toEqual(COMPLAINS)
  })

  it('does not take a commit for a proposal', async () => {
    const talk = await Talk.together(cleo, dora)
    const hidden = await (talk.members.get(cleo) as RawMember).commit()
    await talk.lead.take(hidden.commit)
    await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal: hidden.commit })
    expect(said(await talk.commits({}, { renews: [cleo] }))).toEqual(COMPLAINS)
  })
})

describe('a commit it must not follow: it complains, drops the state and asks to be let in', () => {
  async function complains(talk: Talk, commit: Promise<LineStep>) {
    const step = await commit
    expect(said(step)).toEqual(COMPLAINS)
    expect(step.out[0]).toEqual({ type: 'media_complain', body: { number: talk.number } })
    expect(step.keys).toBeNull()
    expect(talk.line.clock.sendFor()).toBe(0)
  }

  it.each<[string, Partial<Taken>]>([
    ['leads to another state than the one named', { name: toBase64(new Uint8Array(32)) }],
    ['is signed by somebody else than the one named', { by: cleo }],
    ['is unreadable', { commit: 'AAAA' }],
    ['is missing', { commit: undefined as unknown as string }],
    ['removes somebody it does not name', { removes: [] }],
    ['names a removal it does not contain', { removes: [cleo, dora] }],
    ['names a renewal nobody proposed', { renews: [dora] }],
    ['names an addition it does not contain', { adds: [{ user_id: fixtureId(6), package_id: 'AAAA' }] }],
  ])('%s', async (_, spoil) => {
    const talk = await Talk.together(cleo, dora)
    await talk.says('media_seat', { user_id: cleo, status: 'gone', ...talk.place })
    await complains(talk, talk.commits({ removes: [cleo] }, spoil))
  })

  it('lets somebody in with a package the server did not pass on', async () => {
    const talk = await Talk.together()
    const [shown, used] = await Promise.all([RawMember.open(cleo, group), RawMember.open(cleo, group)])
    await talk.sits(shown)
    await complains(talk, talk.commits({ adds: [{ id: cleo, package: used.package }] }))
  })

  it('names another package than the one it used', async () => {
    const talk = await Talk.together()
    const member = await RawMember.open(cleo, group)
    await talk.sits(member)
    await complains(talk, talk.commits({ adds: [{ id: cleo, package: member.package }] }, { adds: [{ user_id: cleo, package_id: await packageIdOf(new Uint8Array(3)) }] }))
  })

  it('uses a package a second time', async () => {
    const talk = await Talk.together()
    const member = await RawMember.open(cleo, group)
    const adds = [{ id: cleo, package: member.package }]
    await talk.sits(member)
    expect(said(await talk.commits({ adds }))).toEqual(['media_proof'])
    await talk.says('media_seat', { user_id: cleo, status: 'gone', ...talk.place })
    expect(said(await talk.commits({ removes: [cleo] }))).toEqual(['media_proof'])
    await talk.sits(member)
    await complains(talk, talk.commits({ adds }))
  })

  it('removes a connected member that was heard lately', async () => {
    const talk = await Talk.together(cleo)
    await complains(talk, talk.commits({ removes: [cleo] }))
  })

  it('contains something else than members coming, going and renewing', async () => {
    const talk = await Talk.together()
    const extra: Proposal[] = [{ proposalType: defaultProposalTypes.group_context_extensions, groupContextExtensions: { extensions: [] } }]
    await complains(talk, talk.commits({ extra }))
  })

  it('renews somebody with the proposal of another member', async () => {
    const talk = await Talk.together(cleo, dora)
    const proposal = await talk.members.get(cleo)?.propose() as string
    await talk.lead.take(proposal)
    await talk.says('media_proposal', { user_id: dora, number: talk.number, proposal })
    await complains(talk, talk.commits({}, { renews: [dora] }))
  })

  it('names a renewal it does not contain', async () => {
    const talk = await Talk.together(cleo)
    await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal: await talk.members.get(cleo)?.propose() })
    await complains(talk, talk.commits({}, { renews: [cleo] }))
  })

  it('lets a member take another name with its renewal', async () => {
    const talk = await Talk.together(cleo)
    const proposal = await talk.members.get(cleo)?.propose({ credential: credentialOf(dora) }) as string
    await talk.lead.take(proposal)
    await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal })
    await complains(talk, talk.commits({}, { renews: [cleo] }))
  })

  it('lets in somebody it does not name', async () => {
    const talk = await Talk.together()
    const member = await RawMember.open(cleo, group)
    await talk.sits(member)
    await complains(talk, talk.commits({ adds: [{ id: cleo, package: member.package }] }, { adds: [] }))
  })
})

describe('a leaf key that nobody can encrypt to, so that nobody could be removed or renewed any more', () => {
  const keys: [string, Uint8Array][] = [['zeros', new Uint8Array(32)], ['5 bytes', new Uint8Array(5).fill(9)], ['nothing', new Uint8Array(0)]]

  it.each(keys)('is refused when a commit lets it in: %s', async (_, key) => {
    const talk = await Talk.together(dora)
    const member = await RawMember.open(cleo, group)
    const adds = [{ id: cleo, package: await member.renewPackageWithLeafKey(key) }]
    await talk.sits(member)
    const step = await talk.commits({ adds })
    expect(said(step)).toEqual(COMPLAINS)
    // This is why.
    await expect(talk.lead.commit({ removes: [dora] })).rejects.toThrow()
  })

  it.each(keys)('is refused in a welcome: %s', async (_, key) => {
    const talk = await Talk.open()
    const { enter } = await talk.enters()
    const member = await RawMember.open(cleo, group)
    const adds = [{ id: cleo, package: await member.renewPackageWithLeafKey(key) }, { id: ben, package: enter.package }]
    expect(said(await talk.commits({ adds }))).toEqual(COMPLAINS)
  })
})

describe('a removal it does follow', () => {
  it('of a member that waits to be let in: it does not hold the state', async () => {
    const talk = await Talk.together(cleo)
    const reloaded = await RawMember.open(cleo, group)
    await talk.sits(reloaded)
    expect(said(await talk.commits({ removes: [cleo] }))).toEqual(['media_proof'])
  })

  it('of a member with an old key, which waits for nothing, but not once that member was let in anew', async () => {
    const talk = await Talk.together(cleo)
    await talk.says('media_seat', { user_id: cleo, status: 'here', old_key: true, ...talk.place })
    const again = await RawMember.open(cleo, group)
    const seat = { user_id: cleo, status: 'here' as const, old_key: true, package: again.package }
    await talk.says('media_seat', { ...seat, ...talk.place })
    expect(said(await talk.commits({ removes: [cleo], adds: [{ id: cleo, package: again.package }] }))).toEqual(['media_proof'])
    expect(said(await talk.commits({ removes: [cleo] }))).toEqual(COMPLAINS)
  })

  it('of a member whose old key is taken out while it is connected', async () => {
    const talk = await Talk.together(cleo)
    await talk.says('media_seat', { user_id: cleo, status: 'here', old_key: true, ...talk.place })
    expect(said(await talk.commits({ removes: [cleo] }))).toEqual(['media_proof'])
  })

  it('of a member it has not heard for 20 minutes', async () => {
    const talk = await Talk.together(cleo)
    talk.now += ABSENT_MS
    expect(said(await talk.commits({ removes: [cleo] }))).toEqual(['media_proof'])
  })

  it('but not of the founder, who waited itself before it founded the group', async () => {
    const talk = await Talk.open()
    const founder = talk.lead
    talk.seats = [{ user_id: anna, status: 'here', package: founder.package }]
    talk.number = 0
    const { enter } = await talk.enters()
    const member = await RawMember.open(cleo, group)
    await talk.sits(member)
    let welcome = ''
    await talk.commits({ adds: [{ id: ben, package: enter.package }, { id: cleo, package: member.package }] }, {}, (made) => {
      welcome = made.welcome as string
      return {}
    })
    await member.join(welcome)
    // Anna renews her key, so Ben knows how old it is.
    const renewed = await talk.lead.commit()
    await member.take(renewed.commit)
    talk.number += 1
    await talk.rename()
    expect(said(await talk.says('media_commit', { by: anna, base: 1, name: talk.name, commit: renewed.commit, ...talk.place }))).toEqual(['media_proof'])
    const made = await member.commit({ removes: [anna] })
    talk.number += 1
    await talk.rename(made.proof)
    expect(said(await talk.says('media_commit', { by: cleo, base: 2, name: talk.name, commit: made.commit, removes: [anna], number: 3, lead: cleo }))).toEqual(COMPLAINS)
  })

  it('but not once a heartbeat of that member came, which nobody else can sign', async () => {
    const talk = await Talk.together(cleo)
    const member = talk.members.get(cleo) as RawMember
    talk.now += ABSENT_MS
    await talk.says('media_beat', { user_id: cleo, heartbeat: await talk.lead.beat(1) })
    await talk.says('media_beat', { user_id: cleo, heartbeat: '!' })
    expect(talk.line.clock.refusesRemoval(cleo)).toBe(false)
    await talk.says('media_beat', { user_id: cleo, heartbeat: await member.beat(1) })
    expect(said(await talk.commits({ removes: [cleo] }))).toEqual(COMPLAINS)
  })
})

describe('a welcome it must not take: it complains and asks again', () => {
  it.each<[string, Partial<Taken>, ((made: Made) => Partial<Made>)?]>([
    ['into a group with another name than the server tells', { name: toBase64(new Uint8Array(32)) }],
    ['that is unreadable', { welcome: 'AAAA' }],
    ['that is a commit', {}, made => ({ welcome: made.commit })],
    ['from somebody who is not in that group', { by: cleo }],
  ])('%s', async (_, spoil, spoilMade) => {
    const talk = await Talk.open()
    const { enter } = await talk.enters()
    const step = await talk.commits({ adds: [{ id: ben, package: enter.package }] }, spoil, spoilMade)
    expect(said(step)).toEqual(COMPLAINS)
    expect(step.keys).toBeUndefined()
  })

  it('into another group', async () => {
    const talk = await Talk.open()
    const { enter } = await talk.enters()
    const elsewhere = await RawMember.open(anna, mediaGroupId(fixtureId(8)) as Uint8Array)
    await elsewhere.found()
    const made = await elsewhere.commit({ adds: [{ id: ben, package: enter.package }] })
    talk.number += 1
    await talk.rename(made.proof)
    const adds = await named([{ id: ben, package: enter.package }])
    expect(said(await talk.says('media_commit', { by: anna, base: 1, name: talk.name, welcome: made.welcome, adds, ...talk.place }))).toEqual(COMPLAINS)
  })

  it.each<[string, Uint8Array | null | undefined, string[]]>([
    ['but takes one that is complete', undefined, ['media_proof']],
    ['without the secret it needs to follow the others', null, COMPLAINS],
    ['with a wrong one', new Uint8Array(32).fill(7), COMPLAINS],
  ])('%s', async (_, secret, says) => {
    const talk = await Talk.open()
    const others = await Promise.all([cleo, dora, fixtureId(5), fixtureId(6)].map(id => RawMember.open(id, group)))
    const first = await talk.lead.commit({ adds: others.map(({ id, package: text }) => ({ id, package: text })) })
    for (const member of others) await member.join(first.welcome as string)
    talk.number += 1
    await talk.rename()
    const { enter } = await talk.enters()
    // It takes somebody out as well, so it renews the path of its maker.
    const adds = [{ id: ben, package: enter.package }]
    const made = await talk.lead.commit({ removes: [dora], adds }, secret === undefined ? undefined : await spoilingPathSecrets(secret))
    talk.number += 1
    await talk.rename(made.proof)
    const step = await talk.says('media_commit', { by: anna, base: talk.number - 1, name: talk.name, welcome: made.welcome, adds: await named(adds), removes: [dora], ...talk.place })
    expect(said(step)).toEqual(says)
    if (secret !== undefined) return
    // Then it follows everybody, wherever they are in the tree.
    const all = [talk.lead, ...others.filter(({ id }) => id !== dora)]
    for (const member of all.slice(1)) await member.take(made.commit)
    for (const maker of all) {
      const next = await maker.commit()
      for (const member of all) if (member !== maker) await member.take(next.commit)
      talk.number += 1
      await talk.rename(next.proof)
      expect(said(await talk.says('media_commit', { by: maker.id, base: talk.number - 1, name: talk.name, commit: next.commit, ...talk.place }))).toEqual(['media_proof'])
    }
  })

  it('goes on sending in its old state after one, for as long as its clock allows', async () => {
    const talk = await Talk.together()
    talk.number += 1
    const step = await talk.says('media_lead', talk.place)
    const { package: text } = step.out[0]?.body as { package: string }
    const bad = await talk.commits({ adds: [{ id: ben, package: text }], removes: [ben] }, { welcome: 'AAAA' })
    expect(bad.out[0]?.type).toBe('media_complain')
    expect(bad.keys).toBeUndefined()
    expect(talk.line.clock.stop()).toBeNull()
  })

  it('asks with a new package when the welcome is for one it replaced', async () => {
    const talk = await Talk.open()
    await talk.enters()
    const old = await RawMember.open(ben, group)
    const step = await talk.commits({ adds: [{ id: ben, package: old.package }] })
    expect(said(step)).toEqual(['media_offer'])
  })
})

describe('a member that is let in anew with its old signature key', () => {
  /** Ben counts 60 seconds in which Cleo was gone. Then Anna lets Cleo in anew. */
  async function again(makePackage: (cleo: RawMember) => Promise<string>) {
    const talk = await Talk.together(cleo)
    await gone(talk, 60_000)
    const member = talk.members.get(cleo) as RawMember
    const text = await makePackage(member)
    await talk.sits(member)
    const step = await talk.commits({ removes: [cleo], adds: [{ id: cleo, package: text }] })
    return { talk, step }
  }

  async function gone(talk: Talk, ms: number) {
    await talk.says('media_seat', { user_id: cleo, status: 'held', ...talk.place })
    for (let left = ms; left > 0; left -= 5000) {
      talk.now += 5000
      talk.line.clock.answered(talk.now)
    }
    talk.seats = [{ user_id: anna, status: 'here' }, { user_id: cleo, status: 'here' }]
    await talk.says('media_seat', { user_id: cleo, status: 'here', ...talk.place })
  }

  const packages: [string, (cleo: RawMember) => Promise<string>][] = [
    ['a new package', member => member.renewPackageOnly()],
    ['the same package', member => Promise.resolve(member.package)],
  ]

  it.each(packages)('is refused by a member that follows the commit: %s', async (_, makePackage) => {
    const { step } = await again(makePackage)
    expect(said(step)).toEqual(COMPLAINS)
    expect(step.keys).toBeNull()
  })

  it.each(packages)('is accepted in a welcome, and starts only the 80 seconds anew: %s', async (_, makePackage) => {
    const { talk, step } = await again(makePackage)
    const { package: text } = step.out[1]?.body as { package: string }
    const welcome = await talk.commits({ removes: [ben], adds: [{ id: ben, package: text }] })
    expect(said(welcome)).toEqual(['media_proof'])
    await gone(talk, 75_000)
    expect(talk.line.clock.stop()).toBeNull()
    await gone(talk, 5000)
    expect(talk.line.clock.stop()).toBe('missing')
  })

  it.each(['two members in one commit', 'a commit that is not what it says'])('starts them anew in every round, also for %s', async (how) => {
    const talk = await Talk.together(cleo, dora)
    const names = how.startsWith('two') ? [cleo, dora] : [cleo]
    const members = names.map(id => talk.members.get(id) as RawMember)
    const adds = members.map(({ id, package: text }) => ({ id, package: text }))
    for (let round = 0; round < 6; round++) {
      for (const id of names) await talk.says('media_seat', { user_id: id, status: 'held', ...talk.place })
      for (let i = 0; i < 4; i++) {
        talk.now += 5000
        talk.line.clock.answered(talk.now)
      }
      for (const member of members) await talk.sits(member)
      const refused = await talk.commits({ removes: names, adds }, names.length > 1 ? {} : { renews: [fixtureId(7)] })
      expect(said(refused)).toEqual(COMPLAINS)
      const { package: text } = refused.out[1]?.body as { package: string }
      talk.now += ASK_MS
      expect(said(await talk.commits({ removes: [ben], adds: [{ id: ben, package: text }] }))).toEqual(['media_proof'])
      expect(talk.line.clock.stop()).toBeNull()
    }
  })

  it('starts nothing anew when it was only its own renewal, or nothing at all', async () => {
    const talk = await Talk.together(cleo)
    await gone(talk, 60_000)
    const proposal = await talk.members.get(cleo)?.propose() as string
    await talk.lead.take(proposal)
    await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal })
    await talk.commits({}, { renews: [cleo] })
    const { package: text } = (await talk.commits({ removes: [ben] })).out[0]?.body as { package: string }
    expect(said(await talk.commits({ adds: [{ id: ben, package: text }] }))).toEqual(['media_proof'])
    await gone(talk, 20_000)
    expect(talk.line.clock.stop()).toBe('missing')
  })
})

describe('coming back', () => {
  it('goes on in the state it holds when that is the current one', async () => {
    const talk = await Talk.together()
    await talk.line.lost()
    talk.now += 3000
    const { enter, step } = await talk.enters()
    expect(enter.state).toEqual({ run: RUN, number: 2, proof: await talk.lead.proof() })
    expect(step).toEqual({ out: [], wakeAt: null })
    expect(said(await talk.commits({}))).toEqual(['media_proof'])
  })

  it('waits for a new key and goes on sending when the group moved on meanwhile', async () => {
    const talk = await Talk.together()
    await talk.line.lost()
    await talk.lead.commit()
    talk.number += 1
    await talk.rename()
    talk.now += 3000
    const { enter, step } = await talk.enters()
    expect(step).toEqual({ out: [], wakeAt: null })
    expect(talk.line.clock.stop()).toBeNull()
    expect((await talk.commits({ removes: [ben], adds: [{ id: ben, package: enter.package }] })).keys).toMatchObject({ entered: true })
    talk.now += WORD_MS - 1
    expect(talk.line.clock.stop()).toBeNull()
  })

  it('goes on sending for 20 seconds from its last answer, not from its return, while nobody lets it in', async () => {
    const talk = await Talk.together()
    await talk.line.lost()
    // The same number, but not the state it holds.
    await talk.rename(toBase64(new Uint8Array(32)))
    talk.now += 3000
    await talk.enters()
    talk.now += WORD_MS - 3001
    expect(talk.line.clock.stop()).toBeNull()
    talk.now += 1
    expect(talk.line.clock.stop()).toBe('apart')
  })

  it.each(['its package waits', 'it is to ask later', 'it has an old key'])('takes a new key when the server does not accept its state although it is the current one: %s', async (how) => {
    const talk = await Talk.together()
    await talk.line.lost()
    talk.now += 9000
    const { state, package: text } = await talk.line.enter()
    expect(state).not.toBeNull()
    talk.n = 0
    const waits = how === 'its package waits'
    talk.seats = [{ user_id: anna, status: 'here' }, { user_id: ben, status: 'here', ...(waits ? { package: text } : {}), ...(how === 'it has an old key' ? { old_key: true } : {}) }]
    if (how === 'it is to ask later') await talk.says('media_later', { wait_ms: 5000 })
    const step = await talk.room()
    if (how === 'it has an old key') expect(said(step)).toEqual(['media_offer'])
    else expect(step).toEqual({ out: [], wakeAt: waits ? null : talk.now + 5000 })
    // It goes on sending in the old one, for 20 seconds from its last answer.
    expect(talk.line.clock.stop()).toBeNull()
    talk.now += WORD_MS - 9000
    expect(talk.line.clock.stop()).toBe('apart')
    if (how === 'it is to ask later') expect(said(await talk.line.act())).toEqual(['media_offer'])
  })

  it('drops its state at once when the server started anew, although the number is the same', async () => {
    const talk = await Talk.together()
    await talk.line.lost()
    talk.run = OTHER_RUN
    await talk.rename()
    const { step } = await talk.enters()
    expect(step).toEqual({ out: [], keys: null, wakeAt: null })
    expect(talk.line.clock.sendFor()).toBe(0)
    const again = await talk.line.enter()
    expect(again.state).toBeNull()
  })

  it('says that it holds no state after 15 seconds away in total', async () => {
    const talk = await Talk.together()
    await talk.line.lost()
    talk.now += AWAY_MS + 1
    expect((await talk.line.enter()).state).toBeNull()
  })

  it('asks for a new key when the 15 seconds ran out before the server answered', async () => {
    const talk = await Talk.together()
    await talk.line.lost()
    talk.now += AWAY_MS
    const { state } = await talk.line.enter()
    expect(state).not.toBeNull()
    talk.now += 1
    talk.n = 0
    expect(said(await talk.room())).toEqual(['media_offer'])
  })

  it('reads nothing of a connection that is gone', async () => {
    const talk = await Talk.together()
    await talk.line.lost()
    expect(await talk.says('media_lead', { number: 0, lead: null })).toEqual({ out: [], wakeAt: null })
  })
})

describe('asking to be let in', () => {
  const without = { user_id: ben, status: 'here' as const }

  it('waits for as long as its own seat has its package, whatever else happens', async () => {
    const talk = await Talk.open()
    await talk.enters()
    for (const [type, body] of [['media_lead', talk.place], ['media_seat', { user_id: cleo, status: 'here', ...talk.place }], ['media_lead', { number: 0, lead: anna }]] as const) {
      expect((await talk.says(type, body)).out).toEqual([])
    }
    expect(said(await talk.says('media_seat', { ...without, ...talk.place }))).toEqual(['media_offer'])
  })

  it('asks at most every 3 seconds, with a new package each time', async () => {
    const talk = await Talk.open()
    await talk.enters()
    const first = await talk.says('media_seat', { ...without, ...talk.place })
    talk.now += 1000
    const early = await talk.says('media_seat', { ...without, ...talk.place })
    expect(early.out).toEqual([])
    expect(early.wakeAt).toBe(talk.now - 1000 + ASK_MS)
    expect(await talk.line.tick()).toEqual(early)
    const second = await talk.wakes(early)
    expect(said(second)).toEqual(['media_offer'])
    expect(second.out).not.toEqual(first.out)
    // Now it waits for an answer: a seat, a welcome, or the time to ask again.
    expect(second.wakeAt).toBeNull()
    expect((await talk.says('media_later', { wait_ms: 9000 })).wakeAt).toBe(talk.now + 9000)
  })

  it('asks when the room shows no package of its own', async () => {
    const talk = await Talk.open()
    await talk.enters()
    await talk.line.lost()
    await talk.line.enter()
    talk.n = 0
    talk.seats = [{ user_id: anna, status: 'here' }]
    expect(said(await talk.room())).toEqual(['media_offer'])
  })

  it('waits as long as the server says', async () => {
    const talk = await Talk.open()
    await talk.line.enter()
    const later = await talk.says('media_later', { wait_ms: 15_000 })
    expect(later).toEqual({ out: [], wakeAt: null })
    talk.seats = [...talk.seats, without]
    const step = await talk.room()
    expect(step).toEqual({ out: [], wakeAt: talk.now + 15_000 })
    expect(said(await talk.wakes(step))).toEqual(['media_offer'])
  })

  it('asks at once when the group is given up, and drops its state', async () => {
    const talk = await Talk.together(cleo)
    const refused = await talk.commits({ removes: [cleo] })
    expect(said(refused)).toEqual(COMPLAINS)
    const { package: text } = refused.out[1]?.body as { package: string }
    await talk.commits({ removes: [ben], adds: [{ id: ben, package: text }] })
    const step = await talk.says('media_lead', { number: 0, lead: cleo })
    expect(said(step)).toEqual(['media_offer'])
    expect(step.keys).toBeNull()
    expect(talk.line.lead).toBe(cleo)
  })
})

describe('the messages of a connection', () => {
  it.each<[string, (talk: Talk) => Promise<LineStep>]>([
    ['one is missing', talk => talk.line.receive('media_lead', talk.n + 2, talk.place)],
    ['one comes twice', talk => talk.line.receive('media_lead', talk.n, talk.place)],
    ['one is unreadable', talk => talk.says('media_lead', { number: -1, lead: null })],
    ['one says something else than yes or no', talk => talk.says('media_seat', { user_id: cleo, status: 'here', old_key: 1, ...talk.place })],
    ['one has a list that is none', talk => talk.says('media_seat', { user_id: cleo, status: 'here', package: 5, ...talk.place })],
    ['the room names a run that is none', talk => talk.says('media_room', { run: '!', seats: [], ...talk.place })],
    ['one has no body', talk => talk.says('media_commit', null)],
  ])('connects again when %s, and reads nothing more until then', async (_, happen) => {
    const talk = await Talk.together()
    expect(await happen(talk)).toEqual({ out: [], reconnect: true, wakeAt: null })
    expect(await talk.says('media_lead', { number: 0, lead: null })).toEqual({ out: [], wakeAt: null })
    expect((await talk.enters()).step).toEqual({ out: [], wakeAt: null })
  })

  it('connects again when the room does not come first', async () => {
    const talk = await Talk.open()
    await talk.line.enter()
    expect((await talk.says('media_lead', talk.place)).reconnect).toBe(true)
  })

  it('passes over what was still on its way from the stay before on the same connection', async () => {
    const talk = await Talk.together()
    await talk.line.enter()
    talk.n = 7
    expect((await talk.says('media_lead', talk.place)).reconnect).toBeUndefined()
    talk.n = 0
    expect((await talk.room()).reconnect).toBeUndefined()
    talk.n += 1
    expect((await talk.says('media_lead', talk.place)).reconnect).toBe(true)
  })

  it('counts a message it does not know and goes on', async () => {
    const talk = await Talk.together()
    expect(await talk.says('media_news', { any: 'thing' })).toEqual({ out: [], wakeAt: null })
    expect(said(await talk.commits({}))).toEqual(['media_proof'])
  })
})

describe('heartbeats', () => {
  it('go out signed when the clock says so, each later than the one before', async () => {
    const talk = await Talk.together(cleo)
    const [beat, ...rest] = (await talk.line.tick()).out
    expect(rest).toEqual([])
    expect(beat?.type).toBe('media_beat')
    const at = (step: typeof beat) => new DataView((fromBase64((step?.body as { heartbeat: string }).heartbeat) as Uint8Array).buffer).getFloat64(6)
    expect((await talk.line.tick()).out).toEqual([])
    await talk.line.lost()
    await talk.enters()
    expect(at((await talk.line.tick()).out[0])).toBeGreaterThan(at(beat))
  })
})

it('forgets the secrets of a state it left, and keeps those it goes on using', async () => {
  const talk = await Talk.together()
  const inside = talk.line as unknown as { held: Held, pack: { own: OwnPackage } | null }
  const before = inside.held.state
  await talk.commits({})
  const now = inside.held.state
  expect(before.keySchedule.exporterSecret).toEqual(new Uint8Array(32))
  expect(now.keySchedule.exporterSecret).not.toEqual(new Uint8Array(32))
  expect(now.signaturePrivateKey.some(byte => byte !== 0)).toBe(true)
  await talk.line.lost()
  await talk.line.enter()
  const unused = inside.pack?.own.privatePackage.initPrivateKey
  await talk.line.enter()
  expect(unused?.every(byte => byte === 0)).toBe(true)
  talk.now += AWAY_MS + 1
  await talk.line.enter()
  expect(now.keySchedule.exporterSecret).toEqual(new Uint8Array(32))
})

it('a call that is over holds nothing', async () => {
  const talk = await Talk.together()
  await talk.line.close()
  expect(talk.line.clock.sendFor()).toBe(0)
  expect((await talk.line.enter()).state).toBeNull()
})

it('no line for an id that is none', async () => {
  expect(await GroupLine.open('ben', channel)).toBeNull()
  expect(await GroupLine.open(ben, 'talk')).toBeNull()
})
