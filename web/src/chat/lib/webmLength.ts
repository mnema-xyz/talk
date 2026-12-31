// A browser's recorder starts writing before it knows the length: Chromium
// leaves it out of the file, Firefox writes a zero and then refuses to jump in
// it. The preview plays a copy with the measured length in its head; what is
// sent stays as it was recorded.

const INFO = [0x15, 0x49, 0xa9, 0x66]
const DURATION = [0x44, 0x89, 0x88]
/** The head comes first and is small; the sound is not searched. */
const HEAD_BYTES = 4096

function indexOf(bytes: Uint8Array, wanted: readonly number[]): number {
  for (let i = 0; i + wanted.length <= bytes.length; i++) {
    if (wanted.every((byte, k) => bytes[i + k] === byte)) return i
  }
  return -1
}

/** An EBML size: how many bytes it takes and what it says, null when it says "unknown" or is cut off. */
function readSize(bytes: Uint8Array, at: number): { width: number; value: number } | null {
  const width = Math.clz32(bytes[at] ?? 0) - 23
  if (width > 8 || at + width > bytes.length) return null
  let value = (bytes[at] ?? 0) & (0xff >> width)
  let unknown = value === 0xff >> width
  for (let i = 1; i < width; i++) {
    const byte = bytes[at + i] ?? 0
    value = value * 256 + byte
    unknown &&= byte === 0xff
  }
  return unknown ? null : { width, value }
}

/** The size in the widest form (8 bytes), which any length fits. */
function writeSize(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigUint64(0, BigInt(value))
  out[0] = 0x01
  return out
}

/** The same recording with its length in the head; the file itself when its head looks different. */
export async function withLength(file: Blob, ms: number): Promise<Blob> {
  const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer())
  const info = indexOf(head, INFO)
  const size = info < 0 ? null : readSize(head, info + INFO.length)
  if (!size) return file
  const body = info + INFO.length + size.width
  const end = body + size.value
  if (end > head.length) return file
  // In units of the file, a millisecond in every recorder's file.
  const length = new Uint8Array(DURATION.length + 8)
  length.set(DURATION)
  new DataView(length.buffer).setFloat64(DURATION.length, ms)
  const there = indexOf(head.subarray(body, end), DURATION)
  if (there >= 0) return new Blob([file.slice(0, body + there), length, file.slice(body + there + length.length)], { type: file.type })
  return new Blob([file.slice(0, info + INFO.length), writeSize(size.value + length.length), file.slice(body, end), length, file.slice(end)], { type: file.type })
}
