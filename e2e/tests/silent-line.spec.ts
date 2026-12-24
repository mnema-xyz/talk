import type { BrowserContext, Page } from '@playwright/test'
import { apiFetch, audioDecodedIn, awaitApiBudget, expectTalkLive, leaveAndClose, responseString, suiteMember } from './helpers'
import { test, expect } from './fixtures'

// Chromium holds the object that opens and seals a line's frames only weakly until it is attached to the line. A garbage
// collection of the frame worker in that moment left every line of an offer connected and silent, in both directions, for
// the rest of the call. It takes a busy machine to meet that moment by chance, so here the worker collects its garbage
// exactly then. The second test takes the lines away altogether: the call has to notice and connect anew by itself.

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')

test.skip(({ browserName }) => browserName !== 'chromium', 'about how Chromium attaches a transformer, with its switch that lets a script collect garbage')
test.use({
  // eslint-disable-next-line no-empty-pattern
  launchOptions: [async ({}, use, info) => {
    const { launchOptions } = info.project.use
    await use({ ...launchOptions, args: [...(launchOptions?.args ?? []), '--js-flags=--expose-gc'] })
  }, { scope: 'worker' }],
})

const opened: BrowserContext[] = []
test.afterEach(() => leaveAndClose(opened))

const COLLECT_AT_ONCE = "self.addEventListener('rtctransform', () => { for (const ms of [0, 5, 20]) setTimeout(() => self.gc(), ms) });"
// The lines of the first connection never reach the worker's own handler; the ones made after five seconds do.
const LOSE_THE_FIRST_LINES = "self.addEventListener('rtctransform', (event) => { if (performance.now() < 5000) event.stopImmediatePropagation() });"

/** Two members, the second one with `extra` run in front of the app's frame worker. */
async function twoMembers(newContext: () => Promise<BrowserContext>, extra: string): Promise<[Page, Page]> {
  const pages: Page[] = []
  for (let i = 0; i < 2; i++) {
    const context = await newContext()
    opened.push(context)
    pages.push(await context.newPage())
  }
  const [owner, member] = pages as [Page, Page]
  await member.context().route('**/assets/mediaFrameWorker*', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, body: `${extra}\n${await response.text()}` })
  })
  await owner.goto('/')
  expect((await apiFetch(owner, 'POST', '/api/auth/login', { username: ADMIN_USER, password: ADMIN_PASSWORD })).status).toBe(200)
  await awaitApiBudget(owner)
  await owner.reload()
  await member.goto('/')
  if (suiteMember.registered) {
    expect((await apiFetch(member, 'POST', '/api/auth/login', { username: suiteMember.username, password: suiteMember.password })).status).toBe(200)
  } else {
    const invite = await apiFetch(owner, 'POST', '/api/admin/invites', { max_uses: 1 })
    expect((await apiFetch(member, 'POST', '/api/auth/register', { username: suiteMember.username, password: suiteMember.password, invite_code: responseString(invite, 'code') })).status).toBe(201)
    suiteMember.registered = true
  }
  await member.reload()
  return [owner, member]
}

async function talkTogether(owner: Page, member: Page) {
  const name = `Silent ${Date.now().toString(36)}`
  expect((await apiFetch(owner, 'POST', '/api/admin/channels', { name, type: 'voice' })).status).toBe(201)
  for (const page of [owner, member]) {
    await page.locator('[data-channel-type="voice"]', { hasText: name }).click()
    await expectTalkLive(page)
  }
}

const SECOND = 48_000

test('members hear each other although the frame worker collects its garbage while the lines are set up', async ({ browser }) => {
  const [owner, member] = await twoMembers(() => browser.newContext({ permissions: ['microphone'] }), COLLECT_AT_ONCE)
  await talkTogether(owner, member)
  await expect.poll(() => audioDecodedIn(member), { timeout: 20_000, message: 'the member hears the owner' }).toBeGreaterThan(SECOND)
  await expect.poll(() => audioDecodedIn(owner), { timeout: 20_000, message: 'the owner hears the member' }).toBeGreaterThan(SECOND)
  // At once, not on a second connection.
  expect(await member.evaluate(() => window.__pcs.length)).toBe(1)
})

test('a call whose lines carry nothing connects anew by itself', async ({ browser }) => {
  test.setTimeout(150_000)
  const [owner, member] = await twoMembers(() => browser.newContext({ permissions: ['microphone'] }), LOSE_THE_FIRST_LINES)
  await talkTogether(owner, member)
  // The proof that the lines are dead: it is connected and packets arrive, and nothing comes out.
  const packets = () => member.evaluate(async () => [...(await window.__pcs[0]?.getStats() ?? new Map()).values()].reduce((sum, stat) => sum + (stat.type === 'inbound-rtp' ? stat.packetsReceived : 0), 0))
  await expect.poll(packets, { timeout: 20_000 }).toBeGreaterThan(50)
  expect(await member.evaluate(() => window.__pcs.length)).toBe(1)
  expect(await audioDecodedIn(member)).toBe(0)

  await expect.poll(() => audioDecodedIn(member), { timeout: 60_000, message: 'the member hears the owner again' }).toBeGreaterThan(SECOND)
  await expect.poll(() => audioDecodedIn(owner), { timeout: 30_000, message: 'the owner hears the member' }).toBeGreaterThan(SECOND)
  expect(await member.evaluate(() => window.__pcs.length)).toBe(2)
})
