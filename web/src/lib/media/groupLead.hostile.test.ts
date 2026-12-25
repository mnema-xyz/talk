// What a hostile member may hand in, and what whoever leads makes of it: the others must be able to follow every commit
// (doc/talk-lead.md, rule 9 and "Messages"), and nobody honest waits because of it.
import { webcrypto } from 'node:crypto'
import { contentTypes, defaultProposalTypes, generateKeyPackage, isDefaultProposal, wireformats, type CiphersuiteImpl } from 'ts-mls'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { FIELD, littleEndian, oddPackage } from './badPackages.fixture'
import type { Held } from './groupFollow'
import { credentialOf, knowing, RawMember, suiteNaming } from './groupRaw.fixture'
import { anna, ben, cleo, commitIn, dora, group, Talk } from './groupTalk.fixture'
import { keyPackageWire, suite, type OwnPackage } from './groupTree'
import { fromBase64, toBase64 } from './lineMessages'
import { decodeMls } from './groupWire.fixture'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

const erik = fixtureId(5)
const zeros = new Uint8Array(32)
const heldBy = (talk: Talk) => (talk.line as unknown as { held: Held }).held
const packageOf = ({ publicPackage }: OwnPackage) => toBase64(keyPackageWire(publicPackage) as Uint8Array)
const wire = (member: RawMember) => fromBase64(member.package) as Uint8Array

/** A package whose init key, with which the welcome is sealed, is `key`: it is written out after the leaf key. */
async function withInitKey(id: string, key: Uint8Array): Promise<string> {
  const cs = await suite()
  let written = 0
  const exportPublicKey: CiphersuiteImpl['hpke']['exportPublicKey'] = async own => (written++ === 1 ? key : cs.hpke.exportPublicKey(own))
  const own = await generateKeyPackage({ credential: credentialOf(id), lifetime: { notBefore: 0n, notAfter: 2n ** 63n - 1n }, cipherSuite: { ...cs, hpke: { ...cs.hpke, exportPublicKey } } })
  return toBase64(keyPackageWire(own.publicPackage) as Uint8Array)
}

describe('a package that nobody can use', () => {
  const packages: [string, (member: RawMember, talk: Talk) => Promise<string> | string][] = [
    ['is that of somebody else', async () => (await RawMember.open(erik, group)).package],
    ['has a leaf key that nothing can be encrypted to', member => member.renewPackageWithLeafKey(zeros)],
    ['has an init key that nothing can be encrypted to', member => withInitKey(member.id, zeros)],
    ['has a signature key that browsers judge differently', async member => packageOf(await oddPackage(member.id, { signatureKey: littleEndian(FIELD + 1n) }))],
    ['has a leaf that is too large', member => member.renewPackageWithKinds(210)],
    ['is too large itself', async member => packageOf(await oddPackage(member.id, { extensions: [{ extensionType: 0x4001, extensionData: new Uint8Array(400) }], capabilities: { extensions: [0x4001] } }))],
    ['has the signature key of its member’s leaf', (_, talk) => (talk.members.get(cleo) as RawMember).renewPackageOnly()],
    ['has one more byte', member => toBase64(new Uint8Array([...wire(member), 0]))],
    ['has a signature that is not right', member => toBase64(wire(member).map((byte, i, all) => (i === all.length - 1 ? byte ^ 1 : byte)))],
    ['is no package', () => toBase64(new Uint8Array(40))],
    ['is not even base64', () => '?'],
  ]

  it.each(packages)('is left alone, its member’s old key is taken out, and the others come in: it %s', async (_, make) => {
    const talk = await Talk.together(cleo)
    const [member, honest] = [await RawMember.open(cleo, group), await RawMember.open(dora, group)]
    await talk.seat(cleo, { package: await make(member, talk), old_key: true })
    await talk.seat(dora, { package: honest.package })
    const step = await talk.leads()
    expect(commitIn(step)).toMatchObject({ adds: [{ user_id: dora }], removes: [cleo] })
    talk.members.clear()
    const after = await talk.accepts(step, [talk.lead, honest])
    expect(after).toEqual({ out: [], wakeAt: null, keys: after.keys })
    expect(await honest.proof()).toBe(heldBy(talk).claim.proof)
  })

  it('is left alone also by who does not lead, which takes out the old key after 5 seconds', async () => {
    const talk = await Talk.together(cleo)
    await talk.seat(cleo, { package: await (await RawMember.open(cleo, group)).renewPackageWithLeafKey(zeros), old_key: true })
    expect((await talk.passes(5000)).out).toEqual([])
    const commit = commitIn(await talk.passes(500))
    expect([commit.removes, commit.adds]).toEqual([[cleo], undefined])
  })
})

it('two packages with the same signature key keep out one of their members at most, and nobody else', async () => {
  const talk = await Talk.together()
  const [first, second, honest] = await Promise.all([cleo, erik, dora].map(id => RawMember.open(id, group))) as [RawMember, RawMember, RawMember]
  second.own = first.own
  await second.renewPackageOnly()
  for (const member of [first, second, honest]) await talk.seat(member.id, { package: member.package })
  let step = await talk.leads()
  const inside: RawMember[] = [talk.lead]
  while (step.out.length > 0) {
    const ids = commitIn(step).adds?.map(add => add.user_id) as string[]
    inside.push(...[first, second, honest].filter(({ id }) => ids.includes(id)))
    step = await talk.accepts(step, inside)
  }
  expect([...heldBy(talk).leaves.keys()]).toEqual(expect.arrayContaining([anna, ben, dora]))
  expect(heldBy(talk).leaves.size).toBe(4)
})

it('lets in fewer when the welcome would be too large, because everybody has as large a leaf as is allowed', async () => {
  const talk = await Talk.open()
  const large = await Promise.all(Array.from({ length: 125 }, async (_, i) => {
    const member = await RawMember.open(fixtureId(20 + i), group)
    return { id: member.id, package: await member.renewPackageWithKinds(100) }
  }))
  await talk.lead.commit({ adds: large })
  talk.seats = [...talk.seats, ...large.map(({ id }) => ({ user_id: id, status: 'here' as const }))]
  await talk.comes()
  await talk.leads()
  const waiting = await Promise.all(Array.from({ length: 20 }, (_, i) => RawMember.open(fixtureId(150 + i), group)))
  talk.leader = anna
  for (const member of waiting) await talk.seat(member.id, { package: member.package })
  const { adds, welcome } = commitIn(await talk.leads())
  expect((fromBase64(welcome as string) as Uint8Array).byteLength).toBeLessThanOrEqual(64 * 1024)
  expect(adds?.length).toBeLessThan(20)
  expect(adds?.length).toBeGreaterThan(0)
}, 20_000)

describe('a renewal that nobody could follow', () => {
  /** Cleo's proposal with something else in it, signed by herself. */
  const proposals: [string, (cleos: RawMember, talk: Talk) => Promise<string>][] = [
    ['makes the leaf too large', cleos => cleos.propose({ capabilities: knowing(210) })],
    ['takes another signature key', async (cleos) => {
      const { privatePackage, publicPackage } = (await RawMember.open(cleo, group)).own
      return cleos.propose({ signatureKeyPair: { signKey: privatePackage.signaturePrivateKey, publicKey: publicPackage.leafNode.signaturePublicKey } })
    }],
    ['takes another name', cleos => cleos.propose({ credential: credentialOf(erik) })],
    ['has a leaf key that nothing can be encrypted to', cleos => proposing(cleos, zeros)],
    ['has the key that somebody else proposes', (cleos, talk) => proposing(cleos, keyOf(talk.proposal))],
    ['is no renewal but a commit', async cleos => (await cleos.commit()).commit],
    ['is that of somebody else', (_, talk) => Promise.resolve(talk.proposal)],
    ['is nothing', () => Promise.resolve('?')],
    ['has a signature that is not right', async cleos => toBase64((fromBase64(await cleos.propose()) as Uint8Array).map((byte, i, all) => (i === all.length - 1 ? byte ^ 1 : byte)))],
    ['has the key of a package that waits', (cleos, talk) => proposing(cleos, talk.waiting)],
  ]
  const proposing = async (member: RawMember, key: Uint8Array) => member.propose({}, await suiteNaming(key))

  it.each(proposals)('is left out, and that of another member is taken up: it %s', async (_, make) => {
    const talk = await Talk.together(cleo, dora)
    const [cleos, doras] = [talk.members.get(cleo) as RawMember, talk.members.get(dora) as RawMember]
    talk.proposal = await doras.propose()
    await talk.lead.take(talk.proposal)
    const erin = await RawMember.open(erik, group)
    talk.waiting = erin.own.publicPackage.leafNode.hpkePublicKey
    await talk.seat(erik, { package: erin.package })
    const before = new Map(heldBy(talk).leaves)
    // The honest ones came first: whoever copies its key comes after it.
    await talk.says('media_proposal', { user_id: dora, number: talk.number, proposal: talk.proposal })
    await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal: await make(cleos, talk) })
    const step = await talk.leads()
    expect(commitIn(step).renews).toEqual([dora])
    await talk.accepts(step, [talk.lead, doras, erin])
    expect(await talk.lead.proof()).toBe(heldBy(talk).claim.proof)
    expect(heldBy(talk).leaves.get(cleo)).toEqual(before.get(cleo))
    expect(heldBy(talk).leaves.get(dora)?.key).not.toBe(before.get(dora)?.key)
  })

  it('makes no commit when there is nothing else to do', async () => {
    const talk = await Talk.together(cleo)
    await talk.leads()
    expect((await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal: '?' })).out).toEqual([])
  })

  it('does not keep whoever tried it from looking for other work in time', async () => {
    const talk = await Talk.together(cleo)
    const bad = (fromBase64(await talk.members.get(cleo)?.propose() as string) as Uint8Array).map((byte, i, all) => (i === all.length - 1 ? byte ^ 1 : byte))
    await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal: toBase64(bad) })
    await talk.passes(3000)
    const member = await RawMember.open(dora, group)
    await talk.seat(dora, { package: member.package })
    const due = talk.now + 5000
    // The proposal is due, and nothing comes of it. The package is not touched before its time.
    const step = await talk.passes(2500)
    expect(step.out).toEqual([])
    expect(step.wakeAt).toBeGreaterThanOrEqual(due)
    expect(step.wakeAt).toBeLessThanOrEqual(due + 500)
    expect(commitIn(await talk.wakes(step)).adds).toMatchObject([{ user_id: dora }])
  })

  it('takes only the first one of a member', async () => {
    const talk = await Talk.together(cleo)
    const member = talk.members.get(cleo) as RawMember
    const [first, second] = [await member.propose(), await member.propose()]
    for (const proposal of [first, second]) await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal })
    await talk.lead.take(first)
    const step = await talk.leads()
    await talk.accepts(step, [talk.lead])
    expect(await talk.lead.proof()).toBe(heldBy(talk).claim.proof)
    expect(heldBy(talk).leaves.get(cleo)?.key).toBe(keyOf(first).join())
  })
})

/** The leaf key in a proposal. */
function keyOf(proposal: string): Uint8Array {
  const message = decodeMls(fromBase64(proposal) as Uint8Array)
  if (message?.wireformat !== wireformats.mls_public_message) throw new Error('expected a public message')
  const { content } = message.publicMessage
  if (content.contentType !== contentTypes.proposal || !isDefaultProposal(content.proposal) || content.proposal.proposalType !== defaultProposalTypes.update) throw new Error('expected a renewal')
  return content.proposal.update.leafNode.hpkePublicKey
}
