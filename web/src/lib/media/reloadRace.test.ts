// Two members of a running Talk reload at about the same time while a third stays.
//
// Runs the real call on the real MediaGroup on production timing and a fake
// clock (reloadTalk.fixture.ts). The relay is honest: in order, lossless, 30 ms.
// What the simulator of the group alone leaves out is the time between the start
// of the call and voice_join (page load, microphone, ICE servers): the group
// opens and its timers run, but its wires wait (mediaRoom.ts) and the hub does
// not relay to it yet. Without the call's repair for it, the Talk stays split
// until the absence limit (about 21 minutes), with everybody listed as present.
import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { PAGE_LOAD_MS, ReloadTalk } from './reloadTalk.fixture'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

let talk: ReloadTalk | null = null
afterEach(async () => {
  await talk?.close()
  talk = null
})

async function secondsUntilHealed(members: number, gap: number, joinAfter: number): Promise<number> {
  const ids = Array.from({ length: members }, (_, index) => fixtureId(index + 1))
  talk = new ReloadTalk(ids)
  await talk.form()
  expect(talk.agreed()).toBe(true)
  talk.reload(ids[0] as string, 0, joinAfter)
  talk.reload(ids[1] as string, gap, joinAfter)
  return talk.healedAfter(30 * 60_000)
}

describe('two members of a Talk reload', () => {
  // The control: with one back before the other goes, nothing splits.
  it('one after the other: the third hears them again at once', { timeout: 60_000 }, async () => {
    expect(await secondsUntilHealed(3, 5000, 300)).toBeLessThan(15)
  })

  it.each([
    { name: 'together: the third hears them again within a minute', members: 3, gap: 200, joinAfter: 300 },
    { name: 'together, and the microphone takes three seconds', members: 3, gap: 1000, joinAfter: 3000 },
    { name: 'together, in a Talk of four', members: 4, gap: 200, joinAfter: 300 },
  ])('$name', { timeout: 60_000 }, async ({ members, gap, joinAfter }) => {
    expect(await secondsUntilHealed(members, gap, joinAfter)).toBeLessThan(60)
  })
})

describe('a member reloads and the join has to wait', () => {
  // The call offers a new key package when the first got no answer for four seconds; a join waits up to five for the microphone.
  it.each([1, 2])('member %i of three has the keys within a second of the join', { timeout: 60_000 }, async (index) => {
    const ids = [1, 2, 3].map(fixtureId)
    talk = new ReloadTalk(ids)
    await talk.form()
    talk.reload(ids[index] as string, 0, 5000)
    await talk.run(PAGE_LOAD_MS + 5000, 50)
    expect(talk.agreed()).toBe(false)
    expect(await talk.until(() => (talk as ReloadTalk).agreed(), 30_000)).toBeLessThan(1000)
  })
})
