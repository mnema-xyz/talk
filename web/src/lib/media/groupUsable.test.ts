import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { large, oddPackage, type Odd } from './badPackages.fixture'
import { keyPackageWire, newKeyPackage, suite } from './groupTree'
import { isUsableLeaf, isUsablePackage, PACKAGE_MAX_BYTES } from './groupUsable'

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
    const identity = new TextEncoder().encode(fixtureId(1))
    const { publicPackage } = await newKeyPackage({ credentialType: 1, identity }, await suite())
    expect(keyPackageWire(publicPackage)?.byteLength).toBe(479)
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
    expect(isUsableLeaf({ ...publicPackage.leafNode, extensions } as typeof publicPackage.leafNode)).toBe(false)
  })
})
