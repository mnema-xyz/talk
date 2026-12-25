import { webcrypto } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { FIELD, littleEndian } from './badPackages.fixture'
import { suite } from './groupTree'
import { isUsableKey, isUsableSignatureKey } from './usableKey'

beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], byte => Number.parseInt(byte, 16))
const HIGHEST = 2n ** 255n
const withHighestBit = (key: Uint8Array) => key.map((byte, i) => (i === 31 ? byte | 0x80 : byte))
const lengths = [0, 5, 31, 33, 64].map(length => new Uint8Array(length).fill(9))
/** Every number that fits but is not below the field, so each stands for one that has another form. */
const notReduced = Array.from({ length: 19 }, (_, i) => littleEndian(FIELD + BigInt(i)))
const small = [0n, 1n, FIELD - 1n].map(n => littleEndian(n))

/** Whether the crypto of the group can really do it, here in Node. */
async function encrypts(key: Uint8Array): Promise<boolean> {
  const { hpke } = await suite()
  try {
    await hpke.seal(await hpke.importPublicKey(key), new Uint8Array(1), new Uint8Array(), new Uint8Array())
    return true
  } catch {
    return false
  }
}

describe('isUsableKey', () => {
  const order8 = ['e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157'].map(bytes)

  it('refuses the points of small order, to which nothing can be encrypted, and other lengths', async () => {
    for (const key of [...small, ...order8, ...lengths]) expect([isUsableKey(key), await encrypts(key)]).toEqual([false, false])
  })

  it('refuses every key that is not in the usual form, whether this browser takes it or not', () => {
    for (const key of notReduced) expect(isUsableKey(key)).toBe(false)
    for (const key of [...small, ...order8, ...notReduced, littleEndian(9n)]) expect(isUsableKey(withHighestBit(key))).toBe(false)
  })

  it('takes the neighbours of those, and the keys that are made', async () => {
    const { hpke } = await suite()
    const made = await Promise.all(Array.from({ length: 50 }, async () => hpke.exportPublicKey((await hpke.generateKeyPair()).publicKey)))
    for (const key of [littleEndian(2n), littleEndian(FIELD - 2n), ...made]) expect([isUsableKey(key), await encrypts(key)]).toEqual([true, true])
  })
})

describe('isUsableSignatureKey', () => {
  const order8 = ['26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a'].map(bytes)

  it('refuses the points of small order with either sign, every form that is not reduced, and other lengths', () => {
    const refused = [...small, ...order8, ...notReduced]
    for (const key of [...refused, ...refused.map(withHighestBit), ...lengths]) expect(isUsableSignatureKey(key)).toBe(false)
  })

  it('takes both signs of others, and the keys that are made', async () => {
    const { signature } = await suite()
    const made = await Promise.all(Array.from({ length: 50 }, async () => (await signature.keygen()).publicKey))
    expect(made.some(key => ((key[31] as number) & 0x80) !== 0)).toBe(true)
    for (const key of [littleEndian(3n), littleEndian(3n + HIGHEST), littleEndian(FIELD - 2n), ...made]) expect(isUsableSignatureKey(key)).toBe(true)
  })
})
