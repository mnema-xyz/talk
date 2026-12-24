import { webcrypto } from 'node:crypto'
import { nodeTypes, type ClientState } from 'ts-mls'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { large, oddPackage, type Odd } from './badPackages.fixture'
import { keyPackageWire, newKeyPackageWithKey, suite } from './groupTree'
import { isUsablePackage, PACKAGE_MAX_BYTES, unusableLeaves } from './groupUsable'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })
afterEach(() => { vi.restoreAllMocks() })

const zeros = new Uint8Array(32)
const usable = async (odd: Odd) => isUsablePackage((await oddPackage(fixtureId(1), odd)).publicPackage)

describe('isUsablePackage', () => {
  it('takes the largest package our page can make, whatever it draws', async () => {
    // The library adds each of its 15 random values to five lists with a chance of one in ten.
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const cs = await suite()
    const identity = new TextEncoder().encode(fixtureId(1))
    const { publicPackage } = await newKeyPackageWithKey({ credentialType: 1, identity }, await cs.signature.keygen(), cs)
    expect(keyPackageWire(publicPackage)?.byteLength).toBeGreaterThan(500)
    expect(isUsablePackage(publicPackage)).toBe(true)
  })

  it('refuses one with a key that not all can use, and one that is too large', async () => {
    expect(await usable({})).toBe(true)
    expect(await usable({ leafKey: zeros })).toBe(false)
    expect(await usable({ initKey: zeros })).toBe(false)
    expect(await usable({ signatureKey: zeros })).toBe(false)
    expect(await usable(large(PACKAGE_MAX_BYTES))).toBe(false)
    // Twice the usual size is too large already.
    expect(await usable(large(400))).toBe(false)
  })
})

describe('isUsablePackage, for a package the library reads but cannot write', () => {
  it('refuses it and does not throw', async () => {
    const { publicPackage } = await oddPackage(fixtureId(1))
    // Read as bytes, but written as the lists this type of extension has.
    const extensions = [{ extensionType: 3, extensionData: new Uint8Array(2) }] as unknown as typeof publicPackage.extensions
    expect(isUsablePackage({ ...publicPackage, extensions })).toBe(false)
  })
})

describe('unusableLeaves', () => {
  /** Leaves 0 to 4 in a tree of 8 places, all nodes but the root filled. */
  async function tree(change: Partial<Record<number, Uint8Array>>, leaves: Partial<Record<number, Odd>> = {}): Promise<ClientState> {
    const ratchetTree = await Promise.all(Array.from({ length: 15 }, async (_, i) => {
      if (i === 7 || i > 8) return undefined
      if (i % 2 === 0) return { nodeType: nodeTypes.leaf, leaf: (await oddPackage(fixtureId(i + 1), { ...(change[i] ? { leafKey: change[i] } : {}), ...leaves[i] })).publicPackage.leafNode }
      return { nodeType: nodeTypes.parent, parent: { hpkePublicKey: change[i] ?? new Uint8Array(32).fill(9), parentHash: new Uint8Array(), unmergedLeaves: [] } }
    }))
    return { ratchetTree } as unknown as ClientState
  }

  it('names nobody in a tree in which all is well', async () => {
    expect(unusableLeaves(await tree({}))).toEqual(new Set())
  })

  it('names a leaf by its key or its size', async () => {
    expect(unusableLeaves(await tree({ 2: zeros }, { 8: large(PACKAGE_MAX_BYTES) }))).toEqual(new Set([1, 4]))
  })

  it('names the leaves under a node, and no empty place', async () => {
    expect(unusableLeaves(await tree({ 5: zeros }))).toEqual(new Set([2, 3]))
    expect(unusableLeaves(await tree({ 3: zeros }))).toEqual(new Set([0, 1, 2, 3]))
    const empty = await tree({ 5: zeros })
    empty.ratchetTree[4] = undefined
    expect(unusableLeaves(empty)).toEqual(new Set([3]))
  })
})
