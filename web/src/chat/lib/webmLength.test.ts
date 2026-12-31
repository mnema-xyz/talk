import { describe, expect, it } from 'vitest'
import { withLength } from './webmLength'

// The first bytes of a recording with the synthetic microphone, as each browser wrote them.
const CHROMIUM = '1a45dfa39f4286810142f7810142f2810442f381084282847765626d42878104428581021853806701ffffffffffffff1549a966992ad7b1830f42404d80864368726f6d655741864368726f6d651654ae6bbfaebdd7810173c5871a262bdd4d98748381028686415f4f50555363a2934f707573486561640101000080bb0000000000e18db584473b80009f8101626481201f43b67501ffffffffffffffe781'
const FIREFOX = '1a45dfa3010000000000001f4286810142f7810142f2810442f381084282847765626d42878102428581021853806701ffffffffffffff114d9b7401000000000000001549a96601000000000000492ad7b1830f424044898800000000000000004d809851546d7578696e674170704c69625765624d2d302e302e31574199515477726974696e674170704c69625765624d2d302e302e311654ae6b0100000000000060ae0100000000000057d7810273c58495a619fb83810256aa8400632ea056bb8404c4b4008686415f4f50555363a2934f707573486561640101380180bb0000000000258688844f505553e1010000000000000db58840e77000000000009f81011f43b67501ffffffffffffffe781'
const INFO = '1549a966'
const LENGTH = '448988'

const fromHex = (hex: string) => new Uint8Array((hex.match(/../g) ?? []).map(byte => parseInt(byte, 16)))
const toHex = async (file: Blob) => Array.from(new Uint8Array(await file.arrayBuffer()), byte => byte.toString(16).padStart(2, '0')).join('')
const seconds12 = (() => {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setFloat64(0, 12_000)
  return Array.from(out, byte => byte.toString(16).padStart(2, '0')).join('')
})()
const measured = async (hex: string) => toHex(await withLength(new Blob([fromHex(hex)], { type: 'audio/webm' }), 12_000))

describe('the length in the copy the preview plays', () => {
  it('is added to a file that has none, at the end of its info part, which grows by it', async () => {
    const out = await measured(CHROMIUM)
    const info = CHROMIUM.indexOf(INFO)
    const body = CHROMIUM.slice(info + 10, info + 10 + 0x19 * 2)
    // The part held 0x19 bytes and holds 11 more.
    expect(out).toBe(`${CHROMIUM.slice(0, info)}${INFO}0100000000000024${body}${LENGTH}${seconds12}${CHROMIUM.slice(info + 10 + 0x19 * 2)}`)
  })

  it('takes the place of the zero Firefox writes; nothing else moves', async () => {
    expect(await measured(FIREFOX)).toBe(FIREFOX.replace(`${LENGTH}0000000000000000`, LENGTH + seconds12))
  })

  it.each([
    ['no info part', '1a45dfa3'],
    ['a part of unknown size', `${INFO}ff2ad7b1`],
    ['a part that is cut off', `${INFO}992ad7`],
    ['a size that is cut off', INFO],
    ['a size no reader takes', `${INFO}00`],
    ['nothing', '']
  ])('leaves a file alone whose head is strange: %s', async (_, hex) => {
    expect(await measured(hex)).toBe(hex)
  })
})
