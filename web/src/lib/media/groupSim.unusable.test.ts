// The simulator with one member whose key package, or renewed leaf, cannot be
// used: the others must not notice (see groupUsable.ts).
import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { inner, large, oddPackage, oddRenewal, offers, type Odd, type OddKeys } from './badPackages.fixture'
import { DEFAULT_TIMING } from './bounds'
import { epochKey, type GroupSim } from './groupSim.fixture'
import { report, runScript, type Script } from './groupSimRun.fixture'
import { MediaGroup } from './group'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })
const open = MediaGroup.open
afterEach(() => { MediaGroup.open = open })

const odd = fixtureId(3)
const zeros = new Uint8Array(32)
const END = 90_000
const steps: Script['steps'] = [[0, 'join', 1], [2000, 'join', 2], [4000, 'join', 3], [6000, 'join', 4], [20_000, 'join', 5], [30_000, 'reload', 2], [45_000, 'reload', 4], [60_000, 'leave', 5]]

/** Runs the script and returns whether 1, 2 and 4 are in one group at the end, and its trace. */
async function run(setup: (sim: GroupSim) => void) {
  let same = false
  const result = await runScript({
    latency: { 1: 40, 2: 40, 3: 40, 4: 40, 5: 40 }, steps, timing: DEFAULT_TIMING, quietAt: END, agreeWithinMs: 1000,
    setup: (sim) => {
      setup(sim)
      sim.after(null, END, () => {
        const honest = sim.live().filter(member => member.id !== odd)
        const keys = honest.map(member => (member.staleAt === null ? epochKey(member.current) : null))
        same = keys.length === 3 && keys.every(key => key !== null && key === keys[0])
      })
    },
  })
  return { same, trace: report(result, 80) }
}

describe('while one member in the Talk', () => {
  it.each<[string, Odd]>([
    ['only offers packages with a leaf key of zeros', { leafKey: zeros }],
    ['only offers packages that leave no room for others', large(31_200)],
  ])('%s, the others come, reload and leave as ever', async (_, what) => {
    const own = await oddPackage(odd, what)
    // Assigned, not spied on: the simulator spies on it itself.
    MediaGroup.open = async (id, channel, timing) => {
      const group = await open.call(MediaGroup, id, channel, timing)
      if (id === odd && group) offers(group, own)
      return group
    }
    const { same, trace } = await run(() => undefined)
    expect(same, trace).toBe(true)
  }, 60_000)

  it.each<[string, OddKeys]>([
    ['renews its leaf with a key of zeros', { key: zeros }],
    ['renews its leaf with one that leaves no room for others', large(31_200)],
  ])('%s and falls silent, the others come, reload and leave as ever', async (_, keys) => {
    const { same, trace } = await run((sim) => {
      sim.after(null, 15_000, () => {
        const member = sim.room.get(odd)
        if (!member?.group) throw new Error('expected a member with a group')
        const group = member.group as MediaGroup & { enqueue<T>(job: () => Promise<T>): Promise<T>, stepListener(step: object): void }
        sim.after(member, 0, () => {
          void group.enqueue(() => oddRenewal(inner(group).state, keys)).then((wire) => {
            group.stepListener({ wires: [wire], epoch: null, key: null })
            sim.sleep(odd, 2 * END)
          })
        })
      })
    })
    expect(same, trace).toBe(true)
  }, 60_000)
})
