import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { leadingZeroBits, sha256, solveProof, solvesTask } from './proof'

function toHex(bytes: Uint8Array): string {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
}

describe('guest proof-of-work', () => {
  it('matches NIST SHA-256 vectors across short and multi-block inputs', () => {
    const samples = ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(130)]
    for (const sample of samples) {
      const expected = createHash('sha256').update(sample, 'utf8').digest('hex')
      const actual = toHex(sha256(new TextEncoder().encode(sample)))
      expect(actual).toBe(expected)
    }
  })

  it('counts leading zero bits accurately', () => {
    expect(leadingZeroBits(new Uint8Array([0x00, 0x00, 0x80]))).toBe(16)
    expect(leadingZeroBits(new Uint8Array([0x00, 0x07, 0xff]))).toBe(13)
    expect(leadingZeroBits(new Uint8Array([0x80, 0x00]))).toBe(0)
    expect(leadingZeroBits(new Uint8Array([0x00, 0x00]))).toBe(16)
  })

  it('solves tasks matching the Go server byte layout (challenge || taskByte || uint32BE)', async () => {
    const challenge = 'test-challenge-base64url'
    const progress: number[] = []
    const solution = await solveProof(challenge, 4, 8, {
      sliceSize: 64,
      onProgress: solved => progress.push(solved)
    })
    expect(solution).toHaveLength(4)
    expect(progress).toEqual([1, 2, 3, 4])

    for (let task = 0; task < solution.length; task++) {
      const nonce = solution[task]!
      expect(solvesTask(challenge, task, nonce, 8)).toBe(true)

      // Independent verification with Node crypto using exact Go binary layout.
      const prefix = Buffer.from(challenge, 'utf8')
      const tail = Buffer.alloc(5)
      tail.writeUInt8(task, 0)
      tail.writeUInt32BE(nonce >>> 0, 1)
      const digest = createHash('sha256').update(Buffer.concat([prefix, tail])).digest()
      expect(digest.readUInt16BE(0) >>> (16 - 8)).toBe(0)
    }
  })

  it('stops cleanly when aborted via AbortSignal', async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(solveProof('abort-me', 16, 13, { signal: ac.signal, sliceSize: 1 })).rejects.toMatchObject({ name: 'AbortError' })
  })
})
