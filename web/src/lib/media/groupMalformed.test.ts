import { webcrypto } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { anna, cleo, COMPLAINS, said, Talk } from './groupTalk.fixture'
import { toBase64 } from './lineMessages'
import { heartbeatLikeWire, mulberry32, randomBytes } from './malformed.fixture'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

const random = mulberry32(0x5eed)
/** Nothing, noise of any length, and noise that starts as an MLS message does (version 1, then the format). */
const junk = () => {
  const bytes = randomBytes(random, Math.floor(random() * 300))
  if (random() < 0.7) bytes.set([0, 1, 0, 1 + Math.floor(random() * 5)].slice(0, bytes.byteLength))
  return toBase64(bytes)
}

describe('bytes that are no message of MLS', () => {
  it('as a package, a renewal or a heartbeat change nothing for the others', async () => {
    const talk = await Talk.together(cleo)
    for (let i = 0; i < 60; i++) {
      await talk.seat(cleo, { package: junk() })
      await talk.seat(cleo, {})
      await talk.says('media_proposal', { user_id: cleo, number: talk.number, proposal: junk() })
      await talk.says('media_beat', { user_id: anna, heartbeat: i % 2 ? junk() : toBase64(heartbeatLikeWire(random)) })
    }
    const step = await talk.commits({})
    expect(said(step)).toEqual(['media_proof'])
    expect(step.keys).toBeTruthy()
  })

  it('as a commit are one that nobody can follow', async () => {
    for (let i = 0; i < 20; i++) {
      const talk = await Talk.open()
      await talk.comes()
      expect(said(await talk.commits({}, { commit: junk() }))).toEqual(COMPLAINS)
    }
  })
})
