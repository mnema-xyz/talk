// A key package, or a member's new leaf, that the group could not go on with:
// it does not come into the tree, its sender alone stays out, and a tree that
// holds one already (an earlier version let it in) gets rid of it.
import { webcrypto } from 'node:crypto'
import { defaultProposalTypes, nodeTypes } from 'ts-mls'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { FIELD, inner, judgesLikeChromium, judgesLikeFirefox, large, littleEndian, oddPackage, oddRenewal, offers, type Odd, type OddKeys } from './badPackages.fixture'
import { MediaGroup, type MediaStep } from './group'
import { suite } from './groupTree'
import { unusableLeaves } from './groupUsable'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

const [alice, bob, carol, dora, erin, frank] = [1, 2, 3, 4, 5, 6].map(fixtureId) as [string, string, string, string, string, string]
const zeros = new Uint8Array(32)

async function open(id: string): Promise<MediaGroup> {
  const group = await MediaGroup.open(id, fixtureId(9)) as MediaGroup
  if (id === bob) judgesLikeFirefox(group)
  else judgesLikeChromium(group)
  return group
}

/** A room behind an honest relay: every wire reaches everybody else, in the order sent. */
class Room {
  readonly groups = new Map<string, MediaGroup>()

  async enter(id: string, group?: MediaGroup) {
    this.groups.set(id, group ?? await open(id))
    await this.settle()
  }

  group(id: string): MediaGroup {
    return this.groups.get(id) as MediaGroup
  }

  async settle(first: [string, MediaStep][] = []) {
    const roster = [...this.groups.keys()].sort()
    const queue = first.flatMap(([id, step]) => step.wires.map(wire => ({ id, wire })))
    const take = (id: string, step: MediaStep) => queue.push(...step.wires.map(wire => ({ id, wire })))
    for (let round = 0; round < 4; round++) {
      for (let next = queue.shift(); next; next = queue.shift()) {
        for (const [id, group] of this.groups) if (id !== next.id) take(id, await group.receive(next.id, next.wire, true))
      }
      for (const [id, group] of this.groups) take(id, await group.sync(roster))
    }
  }

  async send(id: string, wire: Uint8Array) {
    await this.settle([[id, { wires: [wire], epoch: null, key: null }]])
  }

  /** Whom each of `ids` has in its group; all of them must hold the same keys. */
  async together(ids: string[]): Promise<string[]> {
    const seen = await Promise.all(ids.map(async id => (await this.group(id).receive('', new Uint8Array())).verification))
    for (const one of seen) expect(one).toEqual(seen[0])
    return seen[0]?.members ?? []
  }
}

let room: Room
beforeEach(async () => {
  room = new Room()
  for (const id of [alice, bob, dora]) await room.enter(id)
  return async () => { for (const group of room.groups.values()) await group.close() }
})

const odd: [string, Odd][] = [
  ['a leaf key of zeros', { leafKey: zeros }],
  ['a leaf key that only Firefox refuses', { leafKey: littleEndian(2n ** 256n - 39n) }],
  ['a leaf key of 5 bytes', { leafKey: new Uint8Array(5).fill(9) }],
  ['a first key of zeros', { initKey: zeros }],
  ['a signature key that browsers judge differently', { signatureKey: littleEndian(FIELD + 1n) }],
  ['a leaf of 4000 bytes', large(4000)],
  ['a leaf that fits into no welcome with the others', large(31_200)],
  ['a leaf that fits into no welcome', large(32_000)],
]

describe('a key package with', () => {
  it.each(odd)('%s stays out, and everybody else can come, go and come back', async (_, what) => {
    const other = await open(carol)
    offers(other, await oddPackage(carol, what))
    await room.enter(carol, other)
    await room.enter(erin)
    expect(await room.together([alice, bob, dora, erin])).toEqual([alice, bob, dora, erin])
    await room.enter(dora)
    expect(await room.together([alice, bob, dora, erin])).toEqual([alice, bob, dora, erin])
    room.groups.delete(bob)
    await room.settle()
    expect(await room.together([alice, dora, erin])).toEqual([alice, dora, erin])
  })

  it('the key of a newcomer that asks at the same moment does not hold up who else asks', async () => {
    const [other, newcomer] = [await open(carol), await open(erin)]
    offers(other, await oddPackage(carol, { leafKey: inner(newcomer).own.publicPackage.leafNode.hpkePublicKey }))
    room.groups.set(carol, other).set(erin, newcomer)
    await room.enter(frank)
    expect(await room.together([alice, bob, dora, frank])).toContain(frank)
    expect(inner(room.group(alice)).pending.size).toBe(0)
    // The newcomer's next package has a key of its own again.
    await room.enter(erin)
    expect(await room.together([alice, bob, dora, erin, frank])).toEqual([alice, bob, carol, dora, erin, frank])
  })
})

/** Carol comes in with `what`: the committer does not look at it, as the version before did not. */
async function letIn(what: Odd) {
  const other = await open(carol)
  const own = await oddPackage(carol, what)
  offers(other, own)
  room.groups.set(carol, other)
  const roster = [...room.groups.keys()].sort()
  for (const id of [bob, dora]) await room.group(id).receive(carol, inner(other).hello() as Uint8Array)
  inner(room.group(alice)).pending.set(carol, own.publicPackage)
  const step = await room.group(alice).sync(roster)
  for (const id of [bob, dora]) {
    room.group(id).hint(roster)
    for (const wire of step.wires) await room.group(id).receive(alice, wire)
  }
}

describe('a member that an earlier version let in with', () => {
  it.each(odd.filter(([, what]) => !what.initKey && !what.signatureKey).slice(0, 5))('%s: the others stay with the group, and it goes with the next commit', async (_, what) => {
    await letIn(what)
    expect(await room.together([alice, bob, dora])).toEqual([alice, bob, carol, dora])
    await room.enter(dora)
    expect(await room.together([alice, bob, dora])).toEqual([alice, bob, dora])
  })

  it('a signature key that browsers judge differently: whoever could not follow comes back', async () => {
    await letIn({ signatureKey: littleEndian(FIELD + 1n) })
    expect(await room.together([alice, dora])).toEqual([alice, bob, carol, dora])
    await room.enter(bob)
    expect(await room.together([alice, bob, dora])).toEqual([alice, bob, dora])
  })

  it('a leaf of 4000 bytes: a renewal of another member is taken as ever', async () => {
    await letIn(large(4000))
    const [renewal] = await inner(room.group(dora)).commit([], true)
    const steps = [await room.group(alice).receive(dora, renewal as Uint8Array), await room.group(bob).receive(dora, renewal as Uint8Array)]
    expect(steps.map(step => step.wires)).toEqual([[], []])
    expect(await room.together([alice, bob, dora])).toEqual([alice, bob, carol, dora])
  })

  it('a leaf key of zeros: nobody else may be taken out for it', async () => {
    await letIn({ leafKey: zeros })
    const held = inner(room.group(bob)).state
    const [commit] = await inner(room.group(alice)).commit([{ proposalType: defaultProposalTypes.remove, remove: { removed: 2 } }], false)
    await room.group(bob).receive(alice, commit as Uint8Array)
    expect(inner(room.group(bob)).state).toBe(held)
  })

  it('a leaf key of zeros: it is taken out when it leaves', async () => {
    await letIn({ leafKey: zeros })
    room.groups.delete(carol)
    await room.settle()
    expect(await room.together([alice, bob, dora])).toEqual([alice, bob, dora])
  })
})

it('a committer below a node that cannot be used goes on without the others below it', async () => {
  const { ratchetTree } = inner(room.group(alice)).state
  ratchetTree[1] = { nodeType: nodeTypes.parent, parent: { hpkePublicKey: zeros, parentHash: new Uint8Array(), unmergedLeaves: [] } }
  expect(await inner(room.group(alice)).commit([], false)).toHaveLength(1)
  expect(await room.together([alice])).toEqual([alice, dora])
})

describe('a member that renews its leaf', () => {
  const renewals: [string, OddKeys][] = [
    ['a leaf key of zeros', { key: zeros }],
    ['a key of zeros for the node above it', { at: 1, key: zeros }],
    ['a leaf of 31000 bytes', large(31_000)],
  ]
  it.each(renewals)('with %s: the others are together without it at once, and everybody can come back', async (_, keys) => {
    await room.enter(carol)
    const state = inner(room.group(carol)).state
    const wire = await oddRenewal(state, keys)
    // It says nothing after that.
    Object.assign(room.group(carol), { receive: async () => ({ wires: [], epoch: null, key: null }), sync: async () => ({ wires: [], epoch: null, key: null }) })
    await room.send(carol, wire)
    expect(await room.together([alice, bob, dora])).toEqual([alice, bob, carol, dora])
    expect(unusableLeaves(inner(room.group(bob)).state).size).toBe(0)
    await room.enter(dora)
    expect(await room.together([alice, bob, dora])).toEqual([alice, bob, carol, dora])
  })

  it('with a leaf key of zeros: only the committer answers, and not again when it goes on', async () => {
    await room.enter(carol)
    const odds = () => oddRenewal(inner(room.group(carol)).state, { key: zeros })
    const first = await odds()
    expect((await room.group(bob).receive(carol, first)).wires).toEqual([])
    const answer = await room.group(alice).receive(carol, first)
    expect(answer.wires).toHaveLength(1)
    for (const id of [bob, carol, dora]) await room.group(id).receive(alice, answer.wires[0] as Uint8Array)
    expect(await room.together([alice, bob, carol, dora])).toEqual([alice, bob, carol, dora])
    const again = await room.group(alice).receive(carol, await odds())
    expect(again).toMatchObject({ wires: [], epoch: answer.epoch })
  })

  it('right after another member did: the others end up together, without the leaf that cannot be used', async () => {
    await room.enter(carol)
    const wire = await oddRenewal(inner(room.group(carol)).state, { key: zeros })
    const [good] = await inner(room.group(dora)).commit([], true)
    await room.send(dora, good as Uint8Array)
    const left = inner(room.group(alice)).state
    await room.send(carol, wire)
    // Nothing leads back to the epoch the committer gave up.
    expect(left.keySchedule.exporterSecret.every(byte => byte === 0)).toBe(true)
    expect(await room.together([alice, bob, dora])).toEqual([alice, bob, carol, dora])
    for (const id of [alice, bob, dora]) expect(unusableLeaves(inner(room.group(id)).state).size).toBe(0)
    await room.enter(dora)
    expect(await room.together([alice, bob, dora])).toEqual([alice, bob, carol, dora])
  })

  it('with another signature key: refused, and the secrets of the epoch the others keep are untouched', async () => {
    await room.enter(carol)
    const before = inner(room.group(alice)).state
    await room.send(carol, await oddRenewal(inner(room.group(carol)).state, { signatureKeyPair: await (await suite()).signature.keygen() }))
    expect(inner(room.group(alice)).state).toBe(before)
    expect(before.keySchedule.initSecret.some(byte => byte !== 0)).toBe(true)
  })
})
