import type { BrowserContext, Page } from '@playwright/test'
import { apiFetch, expectTalkLive, leaveAndClose, observeFor } from './helpers'
import { test, expect } from './fixtures'

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')
const CHANNEL = `Tabs ${Date.now().toString(36)}`
// A page that joins by itself does so once its socket is up; without a microphone it waits 5 s for one first.
const LONG_ENOUGH_TO_JOIN_MS = 8_000

const opened: BrowserContext[] = []
test.afterEach(() => leaveAndClose(opened))

declare global {
  interface Window { __micAsked: number, __openMicLines: number }
}

/** Counts what a page does before a test could look: how often it asks for the microphone, and how often an open one goes onto a line. */
function watchMicrophone() {
  window.__micAsked = 0
  window.__openMicLines = 0
  const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  navigator.mediaDevices.getUserMedia = (constraints) => { window.__micAsked++; return ask(constraints) }
  const put = RTCRtpSender.prototype.replaceTrack
  RTCRtpSender.prototype.replaceTrack = function (track) {
    if (track?.kind === 'audio' && track.enabled) window.__openMicLines++
    return put.call(this, track)
  }
}

const row = (page: Page) => page.locator('[data-channel-type="voice"]', { hasText: CHANNEL })
const question = (page: Page) => page.getByRole('alertdialog').filter({ hasText: 'Talk hier übernehmen?' })
const mute = (page: Page) => page.getByTestId('toggle-mute')

/** The page shows that the member is in the Talk elsewhere, and stays out of it. */
async function staysOut(page: Page) {
  await expect(page.locator('nav [data-voice-user]')).toHaveCount(1)
  await observeFor(page, LONG_ENOUGH_TO_JOIN_MS)
  expect(await page.evaluate(() => ({ connections: window.__pcs.length, asked: window.__micAsked }))).toEqual({ connections: 0, asked: 0 })
  await expect(page.getByRole('button', { name: 'Verlassen' })).toHaveCount(0)
}

// Every tab of a browser used to read the same note about the running call: a second tab joined by itself, took the call
// away from the first and opened the microphone, also for a member who had muted it.
test('a second tab leaves the call where it is, and the tab of the call comes back muted', async ({ browser }) => {
  test.setTimeout(150_000)
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] })
  opened.push(context)
  await context.addInitScript(watchMicrophone)
  const first = await context.newPage()
  await first.goto('/')
  const dialog = first.getByRole('dialog')
  await dialog.getByLabel('Benutzername').fill(ADMIN_USER)
  await dialog.getByLabel('Passwort').fill(ADMIN_PASSWORD)
  await dialog.getByRole('button', { name: 'Anmelden' }).click()
  await expect(dialog).toBeHidden()
  expect((await apiFetch(first, 'POST', '/api/admin/channels', { name: CHANNEL, type: 'voice' })).status).toBe(201)
  await first.reload()
  await row(first).click()
  await expectTalkLive(first)
  await mute(first).click()
  await expect(mute(first)).toHaveAttribute('aria-pressed', 'true')

  const second = await context.newPage()
  await second.goto('/')
  await staysOut(second)
  // A window the page opens starts with a copy of its sessionStorage, as a duplicated tab does.
  const [copy] = await Promise.all([context.waitForEvent('page'), first.evaluate(() => { window.open('/') })])
  await staysOut(copy)
  await copy.close()
  await expectTalkLive(first)

  // Joining there is the member's own decision.
  await row(second).click()
  await expect(question(second)).toBeVisible()
  await question(second).getByRole('button', { name: 'Abbrechen' }).click()
  await expect(question(second)).toBeHidden()

  await first.reload()
  await expectTalkLive(first)
  await expect(mute(first)).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => first.evaluate(() => window.__pcs.at(-1)?.getSenders().find(s => s.track?.kind === 'audio')?.track?.enabled)).toBe(false)
  expect(await first.evaluate(() => window.__openMicLines)).toBe(0)
  expect(await second.evaluate(() => window.__pcs.length)).toBe(0)
})
