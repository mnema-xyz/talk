import type { BrowserContext } from '@playwright/test'
import { apiFetch, expectTalkLive, leaveAndClose, observeFor } from './helpers'
import { test, expect } from './fixtures'
import { linesHeard, openPeople, record, serveOtherBuild, waitUntilHeard, type Person } from './reload-helpers'

// Three members are in one Talk. The two with the lowest user ids reload at almost the same
// time (a random offset of 0 to RELOAD_MAX_OFFSET_MS, 400 by default), the third stays. Their pages join again by
// themselves. Every member must hear both others again, within RELOAD_LIMIT_S (default 30): after a
// release the app asks everybody to reload, also during a Talk, so this is the normal case.
// Hard limits: the heal wait ends at the limit, every stage has its own timeout and the test
// as a whole ends after limit + 150 s.
//   RELOAD_LIMIT_S         how long to wait for everybody to hear everybody again (default 30)
//   RELOAD_MAX_OFFSET_MS   the largest gap between the two reloads (default 400)
//   RELOAD_OUT             JSON lines with who heard whom and when (default: none)
//   RELOAD_TRACE_DIR       for a run that did not heal: every member's messages about the media group
//   RELOAD_JOIN            'stayer-first' (default), 'stayer-last' or 'ids': the order of the first joins
//   RELOAD_STAYER_BUILD / RELOAD_RELOADERS_BUILD   'other' runs those members on the build in RELOAD_OTHER_DIST

const LIMIT_S = Number(process.env.RELOAD_LIMIT_S ?? 30)
const JOIN = process.env.RELOAD_JOIN ?? 'stayer-first'
const MAX_OFFSET_MS = Number(process.env.RELOAD_MAX_OFFSET_MS ?? 400)
const STAYER_OTHER = process.env.RELOAD_STAYER_BUILD === 'other'
const RELOADERS_OTHER = process.env.RELOAD_RELOADERS_BUILD === 'other'

test.describe.configure({ mode: 'serial' })

const opened: BrowserContext[] = []
test.afterEach(() => leaveAndClose(opened))

test('two members reload together while a third stays: everybody hears everybody again', async ({ browser }) => {
  test.setTimeout((LIMIT_S + 150) * 1000)
  let t0 = Date.now()
  // Which member stays is only known once the ids are: the build per member is decided after sorting, so open all three
  // on the server's build and route the ones that run the other build afterwards.
  const people: Person[] = await openPeople(browser, 3, () => t0)
  opened.push(...people.map(p => p.context))
  const byId = [...people].sort((a, b) => a.id.localeCompare(b.id))
  const [lowest, second, stayer] = byId as [Person, Person, Person]
  const talk = `Reload ${Date.now().toString(36)}`
  expect((await apiFetch(people[0]!.page, 'POST', '/api/admin/channels', { name: talk, type: 'voice' })).status).toBe(201)
  const dist = process.env.RELOAD_OTHER_DIST ?? ''
  if (STAYER_OTHER) await serveOtherBuild(stayer.context, dist)
  if (RELOADERS_OTHER) await Promise.all([lowest, second].map(p => serveOtherBuild(p.context, dist)))
  for (const p of people) {
    await p.page.reload()
    await expect(p.page.locator('[data-channel-type="voice"]', { hasText: talk })).toBeVisible()
  }
  const order = JOIN === 'ids' ? byId : JOIN === 'stayer-last' ? [lowest, second, stayer] : [stayer, lowest, second]
  for (const p of order) {
    await p.page.locator('[data-channel-type="voice"]', { hasText: talk }).click()
    await expectTalkLive(p.page)
  }
  // Before the reload everybody hears both others.
  for (const p of people) await expect.poll(() => linesHeard(p.page), { timeout: 45_000, intervals: [100] }).toBe(2)

  // The two lowest ids reload together; the page rejoins the Talk by itself (voiceSession).
  const offset = Math.round(Math.random() * MAX_OFFSET_MS)
  t0 = Date.now()
  await Promise.all([lowest.page.reload(), observeFor(second.page, offset).then(() => second.page.reload())])
  const { seconds, heard } = await waitUntilHeard(people, 2, LIMIT_S, t0)
  record({
    scenario: 'reload', browser: test.info().project.name, offsetMs: offset, join: JOIN, healedAfterS: seconds, limitS: LIMIT_S, heard,
    stayerBuild: STAYER_OTHER ? 'other' : 'server', reloadersBuild: RELOADERS_OTHER ? 'other' : 'server', lowest: lowest.name, second: second.name, stayer: stayer.name,
  }, people, seconds !== null && seconds <= 20)
  expect(seconds, `still split ${LIMIT_S} s after the reload; lines heard: ${JSON.stringify(heard)}`).not.toBeNull()
})
