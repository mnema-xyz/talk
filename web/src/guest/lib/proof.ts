// Proof-of-work solver for POST /api/guest/check.
// Matches internal/guest/proof.go: for each task in 0..tasks-1, find a uint32
// such that SHA-256(utf8(challenge) || byte(task) || uint32BE(number)) begins
// with at least `bits` leading zero bits. Runs synchronously in short slices
// so the page stays responsive while the guest types their name, and works
// even where SubtleCrypto is unavailable.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
])

const H0 = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
])

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

function compressBlock(state: Uint32Array, block: DataView, offset: number, w: Uint32Array): void {
  for (let i = 0; i < 16; i++) w[i] = block.getUint32(offset + i * 4, false)
  for (let i = 16; i < 64; i++) {
    const w15 = w[i - 15]!
    const w2 = w[i - 2]!
    const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)
    const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)
    w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
  }
  let [a, b, c, d, e, f, g, h] = [
    state[0]!, state[1]!, state[2]!, state[3]!,
    state[4]!, state[5]!, state[6]!, state[7]!
  ]
  for (let i = 0; i < 64; i++) {
    const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
    const ch = (e & f) ^ (~e & g)
    const t1 = (h + s1 + ch + K[i]! + w[i]!) >>> 0
    const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
    const maj = (a & b) ^ (a & c) ^ (b & c)
    const t2 = (s0 + maj) >>> 0
    h = g; g = f; f = e; e = (d + t1) >>> 0
    d = c; c = b; b = a; a = (t1 + t2) >>> 0
  }
  state[0] = (state[0]! + a) >>> 0; state[1] = (state[1]! + b) >>> 0
  state[2] = (state[2]! + c) >>> 0; state[3] = (state[3]! + d) >>> 0
  state[4] = (state[4]! + e) >>> 0; state[5] = (state[5]! + f) >>> 0
  state[6] = (state[6]! + g) >>> 0; state[7] = (state[7]! + h) >>> 0
}

/** Pure FIPS 180-4 SHA-256 returning the 32-byte digest. */
export function sha256(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(data)
  buf[data.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)
  const state = new Uint32Array(H0)
  const w = new Uint32Array(64)
  for (let off = 0; off < paddedLen; off += 64) compressBlock(state, view, off, w)
  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, state[i]!, false)
  return out
}

/** Counts leading zero bits across a digest buffer. */
export function leadingZeroBits(digest: Uint8Array): number {
  let count = 0
  for (const byte of digest) {
    if (byte === 0) {
      count += 8
    } else {
      return count + Math.clz32(byte) - 24
    }
  }
  return count
}

/** Checks whether `nonce` solves one task of `challenge` at `bits` leading zero bits. */
export function solvesTask(challenge: string, task: number, nonce: number, bits: number): boolean {
  const prefix = new TextEncoder().encode(challenge)
  const input = new Uint8Array(prefix.length + 5)
  input.set(prefix)
  input[prefix.length] = task & 0xff
  new DataView(input.buffer).setUint32(prefix.length + 1, nonce >>> 0, false)
  return leadingZeroBits(sha256(input)) >= bits
}

export interface SolveOptions {
  signal?: AbortSignal
  onProgress?: (solved: number, total: number) => void
  /** Hashes computed per slice before yielding to keep typing responsive. */
  sliceSize?: number
}

function yieldFrame(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const err = new Error('aborted')
    err.name = 'AbortError'
    throw err
  }
}

/** Solves every task of a door challenge without blocking the main thread. */
export async function solveProof(
  challenge: string,
  tasks: number,
  bits: number,
  options: SolveOptions = {}
): Promise<number[]> {
  const { signal, onProgress, sliceSize = 2048 } = options
  const prefix = new TextEncoder().encode(challenge)
  const paddedLen = Math.ceil((prefix.length + 5 + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(prefix)
  buf[prefix.length + 5] = 0x80
  const view = new DataView(buf.buffer)
  const bitLen = (prefix.length + 5) * 8
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  const state = new Uint32Array(8)
  const w = new Uint32Array(64)
  const solution: number[] = []
  let steps = 0

  for (let task = 0; task < tasks; task++) {
    buf[prefix.length] = task & 0xff
    for (let nonce = 0; ; nonce++) {
      if (++steps >= sliceSize) {
        steps = 0
        checkAborted(signal)
        await yieldFrame()
      }
      view.setUint32(prefix.length + 1, nonce >>> 0, false)
      state.set(H0)
      for (let off = 0; off < paddedLen; off += 64) compressBlock(state, view, off, w)
      if (Math.clz32(state[0]!) >= bits) {
        solution.push(nonce)
        onProgress?.(task + 1, tasks)
        break
      }
    }
  }
  checkAborted(signal)
  return solution
}
