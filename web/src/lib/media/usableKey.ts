// Which public keys all members can use. Libraries differ in what they do with
// a key that is not written the way RFC 7748 and RFC 8032 write it, and with
// the few points of small order (RFC 9180, section 7.1.4). So the form of the
// key decides, by its bytes alone, and every browser comes to the same answer.
// The server has the same rule (internal/ws/mediaframe/keypackage.go).

/** 2^255 - 19, the field of both curves. Numbers are hex here, the highest digit first: they compare like text. */
const FIELD = `7${'f'.repeat(61)}ed`

/** 0, 1 and FIELD - 1, which stand for points of small order on both curves. */
const SMALL = ['0'.repeat(64), `${'0'.repeat(63)}1`, `7${'f'.repeat(61)}ec`]
/** With the two points of order 8: their u for X25519, their y for Ed25519. */
const SMALL_X25519 = new Set([
  ...SMALL,
  '00b8495f16056286fdb1329ceb8d09da6ac49ff1fae35616aeb8413b7c7aebe0',
  '57119fd0dd4e22d8868e1c58c45c44045bef839c55b1d0b1248c50a3bc959c5f',
])
const SMALL_ED25519 = new Set([
  ...SMALL,
  '05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826',
  '7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7',
])

/** The 32 bytes of a key, lowest first, as a number. */
const toNumber = (key: Uint8Array) => Array.from(key, byte => byte.toString(16).padStart(2, '0')).reverse().join('')

/** Whether something can be encrypted to this X25519 key. */
export function isUsableKey(key: Uint8Array): boolean {
  const u = toNumber(key)
  return key.byteLength === 32 && u < FIELD && !SMALL_X25519.has(u)
}

/** Whether a signature under this Ed25519 key can be judged. The highest bit is the sign of x, all others are y. */
export function isUsableSignatureKey(key: Uint8Array): boolean {
  const y = toNumber(key.map((byte, i) => (i === 31 ? byte & 0x7f : byte)))
  return key.byteLength === 32 && y < FIELD && !SMALL_ED25519.has(y)
}
