// A tree of the group holds no key twice, neither in a leaf nor in a node. So whoever took the key of a package that waits
// would keep its member out: a key belongs to whoever showed it first (doc/talk-lead.md, "Messages").
import { webcrypto } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { oddPackage } from './badPackages.fixture'
import { RawMember, spoilingNodeKey, suiteNaming } from './groupRaw.fixture'
import { cleo, commitIn, COMPLAINS, dora, group, said, Talk } from './groupTalk.fixture'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

const erik = fixtureId(5)
const leafKey = (member: RawMember) => member.own.publicPackage.leafNode.hpkePublicKey

/** Dora waits with an honest package. */
async function waiting(...others: string[]) {
  const talk = await Talk.together(...others)
  const member = await RawMember.open(dora, group)
  await talk.seat(dora, { package: member.package })
  return { talk, member }
}
/** Somebody waits with a package that has this leaf key. */
async function copyOf(id: string, key: Uint8Array): Promise<RawMember> {
  const member = await RawMember.open(id, group)
  member.own = await oddPackage(id, { leafKey: key })
  return member
}
async function proposes(talk: Talk, key?: Uint8Array) {
  const member = talk.members.get(cleo) as RawMember
  const proposal = await member.propose({}, key && await suiteNaming(key))
  await talk.lead.take(proposal)
  const step = await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal })
  return { step, key: member.renewedKey }
}

describe('a commit that takes the key of a package that waits', () => {
  it.each([['its maker’s leaf', 0], ['the node above', 1]])('is refused: for %s', async (_, at) => {
    const { talk, member } = await waiting(cleo)
    const context = await spoilingNodeKey(leafKey(member), at)
    const commit = talk.lead.commit.bind(talk.lead)
    talk.lead.commit = change => commit(change, context)
    expect(said(await talk.commits({}))).toEqual(COMPLAINS)
  })

  it('is refused: for a renewal that was proposed later', async () => {
    const { talk, member } = await waiting(cleo)
    await proposes(talk, leafKey(member))
    expect(said(await talk.commits({}, { renews: [cleo] }))).toEqual(COMPLAINS)
  })

  it('is refused: for another member it lets in', async () => {
    const { talk, member } = await waiting()
    const copy = await copyOf(erik, leafKey(member))
    await talk.seat(erik, { package: copy.package })
    expect(said(await talk.commits({ adds: [{ id: erik, package: copy.package }] }))).toEqual(COMPLAINS)
  })

  it('is followed when it lets that member in', async () => {
    const { talk, member } = await waiting()
    expect(said(await talk.commits({ adds: [{ id: dora, package: member.package }] }))).toEqual(['media_proof'])
  })
})

describe('a package with a key that somebody else showed first', () => {
  it('blames nobody who commits that renewal, and is not used', async () => {
    const talk = await Talk.together(cleo)
    const { key } = await proposes(talk)
    const copy = await copyOf(erik, key)
    await talk.seat(erik, { package: copy.package })
    expect(said(await talk.commits({}, { renews: [cleo] }))).toEqual(['media_proof'])
    expect((await talk.leads()).out).toEqual([])
  })

  it('blames nobody for a key that is in the group already', async () => {
    const talk = await Talk.together(cleo)
    const copy = await copyOf(erik, leafKey(talk.members.get(cleo) as RawMember))
    await talk.seat(erik, { package: copy.package })
    expect(said(await talk.commits({}))).toEqual(['media_proof'])
    expect((await talk.leads()).out).toEqual([])
  })

  it('does not come in, and the one it copied does', async () => {
    const { talk, member } = await waiting()
    const copy = await copyOf(erik, leafKey(member))
    await talk.seat(erik, { package: copy.package })
    expect(commitIn(await talk.leads()).adds).toMatchObject([{ user_id: dora }])
  })

  it('is not judged by a member that comes back and cannot know who was first: it uses neither, and blames nobody', async () => {
    const { talk, member } = await waiting()
    const copy = await copyOf(erik, leafKey(member))
    await talk.seat(erik, { package: copy.package })
    await talk.line.lost()
    await talk.enters()
    expect((await talk.leads()).out).toEqual([])
    expect(said(await talk.commits({ adds: [{ id: dora, package: member.package }] }))).toEqual(['media_proof'])
  })
})
