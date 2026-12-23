import type { BrowserContext, Page } from '@playwright/test'
import { apiFetch, audioDecodedIn, expectTalkLive, leaveAndClose, responseString, suiteMember } from './helpers'
import { test, expect } from './fixtures'

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')
const VOICE_CHANNEL = `Behind ${Date.now().toString(36)}`

const opened: BrowserContext[] = []
test.afterEach(() => leaveAndClose(opened))

async function signIn(page: Page, username: string, password: string) {
  await page.goto('/')
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Benutzername').fill(username)
  await dialog.getByLabel('Passwort').fill(password)
  await dialog.getByRole('button', { name: 'Anmelden' }).click()
  await expect(dialog).toBeHidden()
}

/** The Owner and a second member, each in a window of their own, both in the same new Talk. */
async function twoInATalk(owner: Page, member: Page) {
  await signIn(owner, ADMIN_USER, ADMIN_PASSWORD)
  expect((await apiFetch(owner, 'POST', '/api/admin/channels', { name: VOICE_CHANNEL, type: 'voice' })).status).toBe(201)
  if (suiteMember.registered) {
    await signIn(member, suiteMember.username, suiteMember.password)
  } else {
    const invite = await apiFetch(owner, 'POST', '/api/admin/invites', { max_uses: 1 })
    await member.goto('/')
    expect((await apiFetch(member, 'POST', '/api/auth/register', { username: suiteMember.username, password: suiteMember.password, invite_code: responseString(invite, 'code') })).status).toBe(201)
    suiteMember.registered = true
  }
  for (const page of [owner, member]) {
    await page.reload()
    await page.locator('[data-channel-type="voice"]', { hasText: VOICE_CHANNEL }).click()
    await expectTalkLive(page)
  }
}

const hears = async (page: Page) => {
  const before = await audioDecodedIn(page)
  await expect.poll(() => audioDecodedIn(page), { timeout: 20_000 }).toBeGreaterThan(before)
}

/** Whether the browser tells this page about its devices now, or keeps the question open. */
const deviceListAnswers = (page: Page) => page.evaluate(() => Promise.race([
  navigator.mediaDevices.enumerateDevices().then(() => true),
  new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000)),
]))

// Someone reloads and goes on in another window at once (back to the game). Firefox answers some questions of a page
// only while its window is in front, so nothing on the way back into the Talk may wait for those: the page never
// joined, the server gave its seat up after 30 s, and nobody heard it until its window came to the front again.
test('a member whose page reloads behind another window comes back into the Talk', async ({ browser, browserName }) => {
  test.setTimeout(150_000)
  const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext({ permissions: ['microphone', 'camera'] })))
  opened.push(...contexts)
  const [owner, member, other] = await Promise.all(contexts.map(context => context.newPage())) as [Page, Page, Page]
  await other.goto('/')
  await twoInATalk(owner, member)
  await hears(owner)

  // The page is held at the last request before it asks for the microphone, until the other window is in front.
  let release: () => void = () => {}
  const inFront = new Promise<void>(resolve => { release = resolve })
  await member.route('**/api/webrtc/config', async (route) => { await inFront; await route.continue() })
  const rejoining = member.waitForRequest('**/api/webrtc/config')
  await member.reload()
  await rejoining
  await other.bringToFront()
  // Without this the test would prove nothing: the member's window really is behind.
  if (browserName === 'firefox') expect(await deviceListAnswers(member)).toBe(false)
  release()

  await expectTalkLive(member)
  await hears(owner)
  await hears(member)
})
