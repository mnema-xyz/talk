// Members that reload together (a page load and a time until voice_join in which the group runs but its wires wait),
// and members that open an empty Talk together, on the honest relay. Every script must end with the room agreed.
// groupExplore.fixture.ts reloadScripts() lists them; the first test is the measured browser case.
import { webcrypto } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { reloadScripts } from './groupExplore.fixture'
import { report, runScript } from './groupSimRun.fixture'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

const scripts = reloadScripts()

describe('members that reload or open the Talk together', () => {
  it('the two lowest ids reload 100 ms apart and the third stays: everybody agrees again', async () => {
    const named = scripts.find(item => item.name.startsWith('3 members, m1 and m2 reload 0 ms apart, join after 300'))
    expect(named).toBeDefined()
    const result = await runScript((named as typeof scripts[number]).script)
    expect(result.violations, report(result)).toEqual([])
    expect(result.agreedAfterMs).not.toBeNull()
  }, 120_000)

  it.each(scripts.map(item => [item.name, item] as const))('%s', async (_name, named) => {
    const result = await runScript(named.script)
    expect(result.violations, report(result)).toEqual([])
    expect(result.agreedAfterMs, report(result)).not.toBeNull()
  }, 120_000)
})
