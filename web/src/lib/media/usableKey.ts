// X25519 takes any 32 bytes for a key, but with these the shared secret is
// always zero, so browsers refuse to encrypt to them (RFC 7748, section 6.1;
// RFC 9180, section 7.1.4). They are the points of small order. The highest bit
// of a key does not count.
const FF30 = 'ff'.repeat(30)
const SMALL_ORDER = new Set([
  '00'.repeat(32),
  `01${'00'.repeat(31)}`,
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
  `ec${FF30}7f`,
  `ed${FF30}7f`,
  `ee${FF30}7f`,
])
// Firefox also refuses these five, exactly as they are, although they would do.
const REFUSED_BY_FIREFOX = new Set([
  `d9${FF30}ff`,
  `da${FF30}ff`,
  `db${FF30}ff`,
  'cdeb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880',
  '4c9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f11d7',
])

const toHex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

/** Whether every browser can encrypt something to this X25519 key. The answer does not depend on the browser, so all members agree. */
export function isUsableKey(key: Uint8Array): boolean {
  if (key.byteLength !== 32 || REFUSED_BY_FIREFOX.has(toHex(key))) return false
  return !SMALL_ORDER.has(toHex(key.map((byte, i) => (i === 31 ? byte & 0x7f : byte))))
}
