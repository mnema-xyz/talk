import { webcrypto } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { suite } from './groupTree'
import { isUsableKey } from './usableKey'

beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], byte => Number.parseInt(byte, 16))
const ff = (first: string) => bytes(`${first}${'ff'.repeat(30)}7f`)
const highestBit = (key: Uint8Array) => key.map((byte, i) => i === 31 ? byte | 0x80 : byte)

const smallOrder = [
  new Uint8Array(32), bytes(`01${'00'.repeat(31)}`), ff('ec'), ff('ed'), ff('ee'),
  bytes('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800'),
  bytes('5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157'),
]

/** Measured with Firefox 162: it compares the raw bytes with a list of its own. */
const refusedByFirefox = [
  ...['d9', 'da', 'db'].map(first => highestBit(ff(first))),
  bytes('cdeb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880'),
  bytes('4c9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f11d7'),
]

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

describe('a key that something can be encrypted to', () => {
  it.each<[string, Uint8Array[], boolean]>([
    ['refuses the points of small order', smallOrder, false],
    ['also with the highest bit set', smallOrder.map(highestBit), false],
    ['refuses other lengths', [new Uint8Array(0), new Uint8Array(5).fill(9), new Uint8Array(31).fill(9), new Uint8Array(33).fill(9)], false],
    ['takes the neighbours of those points', [ff('eb'), ff('ef'), bytes(`02${'00'.repeat(31)}`)], true],
    ['takes any other', Array.from({ length: 50 }, () => webcrypto.getRandomValues(new Uint8Array(32))), true],
  ])('%s, as the crypto of the group does', async (_, keys, usable) => {
    for (const key of keys) expect([isUsableKey(key), await encrypts(key)]).toEqual([usable, usable])
  })

  it('refuses what only Firefox refuses, but not the same keys without the highest bit', async () => {
    for (const key of refusedByFirefox) expect([isUsableKey(key), await encrypts(key)]).toEqual([false, true])
    for (const key of refusedByFirefox) expect(isUsableKey(key.map((byte, i) => i === 31 ? byte & 0x7f : byte))).toBe(true)
  })
})
