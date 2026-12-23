import type { BrowserContext, Page } from '@playwright/test'
import { apiFetch, expectTalkLive, leaveAndClose } from './helpers'
import { test, expect } from './fixtures'
import { linesHeard, openPeople, record, waitUntilHeard } from './reload-helpers'

// Four members do the same at the same moment: join an EMPTY Talk (RELOAD_SCENARIO=empty), or all leave a running
// Talk and join it again (RELOAD_SCENARIO=rejoin). Everybody must hear the three others within RELOAD_LIMIT_S (45).
// Hard limits as in reload-split.spec.ts; RELOAD_OUT and RELOAD_TRACE_DIR as there.

const LIMIT_S = Number(process.env.RELOAD_LIMIT_S ?? 45)
const SCENARIO = process.env.RELOAD_SCENARIO ?? 'empty'

test.describe.configure({ mode: 'serial' })

const opened: BrowserContext[] = []
test.afterEach(() => leaveAndClose(opened))

test(`four members, ${SCENARIO}: everybody hears everybody`, async ({ browser }) => {
  test.setTimeout((LIMIT_S + 180) * 1000)
  let t0 = Date.now()
  const people = await openPeople(browser, 4, () => t0)
  opened.push(...people.map(p => p.context))
  const talk = `Together ${Date.now().toString(36)}`
  expect((await apiFetch(people[0]!.page, 'POST', '/api/admin/channels', { name: talk, type: 'voice' })).status).toBe(201)
  for (const p of people) {
    await p.page.reload()
    await expect(p.page.locator('[data-channel-type="voice"]', { hasText: talk })).toBeVisible()
  }
  const join = (page: Page) => page.locator('[data-channel-type="voice"]', { hasText: talk }).click()
  if (SCENARIO === 'rejoin') {
    for (const p of people) {
      await join(p.page)
      await expectTalkLive(p.page)
    }
    for (const p of people) await expect.poll(() => linesHeard(p.page), { timeout: 60_000, intervals: [100] }).toBe(3)
    await Promise.all(people.map(p => p.page.getByRole('button', { name: 'Verlassen' }).first().click()))
    await Promise.all(people.map(p => expect(p.page.getByRole('button', { name: 'Verlassen' })).toHaveCount(0)))
  }
  t0 = Date.now()
  await Promise.all(people.map(p => join(p.page)))
  const { seconds, heard } = await waitUntilHeard(people, 3, LIMIT_S, t0)
  record({ scenario: SCENARIO, browser: test.info().project.name, healedAfterS: seconds, limitS: LIMIT_S, heard, build: process.env.RELOAD_BUILD ?? 'server' }, people, seconds !== null && seconds <= 20)
  expect(seconds, `not everybody heard everybody within ${LIMIT_S} s; lines heard: ${JSON.stringify(heard)}`).not.toBeNull()
})
