import { webcrypto } from 'node:crypto'
import { defaultExtensionTypes } from 'ts-mls'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FIELD, littleEndian, oddPackage } from './badPackages.fixture'
import { credentialOf, knowing, named, RawMember, spoilingNodeKey } from './groupRaw.fixture'
import type { Seats } from './groupSeats'
import { isUsableSignatureKey } from './usableKey'
import { suite } from './groupTree'
import { anna, ben, cleo, COMPLAINS, dora, group, OTHER_RUN, said, Talk } from './groupTalk.fixture'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

// Each kind of extension a leaf says it knows takes two bytes. A leaf of ours takes less than 400 bytes, and 640 are allowed.
describe('a leaf so large that the next newcomer’s welcome could become too large', () => {
  const sizes: [string, number, string[]][] = [['a little larger than ours', 80, ['media_proof']], ['too large', 210, COMPLAINS]]

  it.each(sizes)('is judged when its owner renews it with a commit of its own: %s', async (_, kinds, says) => {
    const talk = await Talk.together(cleo)
    expect(said(await talk.commits({ leafNodePatch: { capabilities: knowing(kinds) } }))).toEqual(says)
  })

  it.each(sizes)('is judged when its owner proposed the renewal: %s', async (_, kinds, says) => {
    const talk = await Talk.together(cleo)
    const proposal = await talk.members.get(cleo)?.propose({ capabilities: knowing(kinds) }) as string
    await talk.lead.take(proposal)
    await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal })
    expect(said(await talk.commits({}, { renews: [cleo] }))).toEqual(says)
  })

  it.each(sizes)('is judged when a package brings it: %s', async (_, kinds, says) => {
    const talk = await Talk.together()
    const member = await RawMember.open(cleo, group)
    const adds = [{ id: cleo, package: await member.renewPackageWithKinds(kinds) }]
    await talk.sits(member)
    expect(said(await talk.commits({ adds }))).toEqual(says)
  })

  it.each(sizes)('is judged when it is there already and I am let in: %s', async (_, kinds, says) => {
    const talk = await Talk.open()
    await talk.lead.commit({ leafNodePatch: { capabilities: knowing(kinds) } })
    expect(said(await talk.comes())).toEqual(says)
  })
})

describe('a leaf with a signature key that browsers judge differently, so that some could follow and others not', () => {
  const odd = () => oddPackage(cleo, { signatureKey: littleEndian(FIELD + 1n) })

  // Chromium and Node 24 take such a key, Firefox, Safari and Node 26 do not. Here all do, whatever Node runs the test: so
  // it is the form of the key that decides.
  beforeEach(async () => {
    const { signature } = await suite()
    const verify = signature.verify.bind(signature)
    vi.spyOn(signature, 'verify').mockImplementation(async (key, message, signed) => !isUsableSignatureKey(key) || verify(key, message, signed))
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('is refused when a commit lets it in', async () => {
    const talk = await Talk.together()
    const member = await RawMember.open(cleo, group)
    member.own = await odd()
    await talk.sits(member)
    expect(said(await talk.commits({ adds: [{ id: cleo, package: member.package }] }))).toEqual(COMPLAINS)
  })

  it('is refused in a welcome', async () => {
    const talk = await Talk.open()
    const member = await RawMember.open(cleo, group)
    member.own = await odd()
    await talk.lead.commit({ adds: [{ id: cleo, package: member.package }] })
    expect(said(await talk.comes())).toEqual(COMPLAINS)
  })
})

it('refuses to come into a group that carries something itself, for every welcome would have to bring it', async () => {
  const talk = await Talk.open()
  // Of this kind ts-mls takes any size, and no member has to know it.
  const sender = { signaturePublicKey: new Uint8Array(20_000), credential: credentialOf(dora) }
  await talk.lead.found([{ extensionType: defaultExtensionTypes.external_senders, extensionData: [sender] }])
  expect(said(await talk.comes())).toEqual(COMPLAINS)
})

describe('a node above the maker of a commit, with a key that nothing can be encrypted to', () => {
  it('is refused in a commit', async () => {
    const talk = await Talk.together(cleo, dora)
    const context = await spoilingNodeKey(new Uint8Array(32))
    const commit = talk.lead.commit.bind(talk.lead)
    talk.lead.commit = change => commit(change, context)
    expect(said(await talk.commits({}))).toEqual(COMPLAINS)
  })

  it('is refused in a welcome, also by who is not below that node', async () => {
    const talk = await Talk.open()
    const others = await Promise.all([cleo, dora].map(id => RawMember.open(id, group)))
    await talk.lead.commit({ adds: others.map(({ id, package: text }) => ({ id, package: text })) })
    const { enter } = await talk.enters()
    // Ben gets the place of Dora, beside the node above Anna and Cleo.
    const adds = [{ id: ben, package: enter.package }]
    const made = await talk.lead.commit({ removes: [dora], adds }, await spoilingNodeKey(new Uint8Array(32)))
    talk.number += 1
    await talk.rename(made.proof)
    expect(said(await talk.says('media_commit', { by: anna, base: 1, name: talk.name, welcome: made.welcome, adds: await named(adds), removes: [dora], ...talk.place }))).toEqual(COMPLAINS)
  })
})

describe('the renewals I keep', () => {
  const kept = (talk: Talk) => [...(talk.line as unknown as { seats: Seats }).seats.renewals.keys()]

  /** Ben connects again, and the room shows this renewal of Cleo. */
  async function backWith(talk: Talk, proposal: string) {
    await talk.line.lost()
    talk.seats = [...talk.seats.filter(seat => seat.user_id !== cleo), { user_id: cleo, status: 'here', proposal }]
    return talk.enters()
  }

  it('include the one the room shows when I come back', async () => {
    const talk = await Talk.together(cleo)
    const proposal = await talk.members.get(cleo)?.propose() as string
    await talk.lead.take(proposal)
    await backWith(talk, proposal)
    expect(said(await talk.commits({}, { renews: [cleo] }))).toEqual(['media_proof'])
  })

  it.each<[string, (talk: Talk) => void]>([
    ['the group moved on meanwhile', (talk) => { talk.number += 1 }],
    ['the server started anew at the same number', (talk) => { talk.run = OTHER_RUN }],
  ])('are only those of the current state: %s', async (_, change) => {
    const talk = await Talk.together(cleo, dora)
    await talk.says('media_proposal', { user_id: dora, number: talk.number, proposal: 'old' })
    change(talk)
    await talk.rename()
    await backWith(talk, 'new')
    expect(kept(talk)).toEqual([cleo])
  })
})
