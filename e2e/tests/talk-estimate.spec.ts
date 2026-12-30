import type { BrowserContext, Page } from '@playwright/test'
import { apiFetch, expectTalkLive, leaveAndClose, observeFor, responseString } from './helpers'
import { test, expect } from './fixtures'

// A browser finds out what its line carries by sending padding on the video lines, long before anybody shares anything,
// and the server's feedback tells it what arrived. The server once left that padding unread, so all of it counted as lost:
// within three seconds of joining, the browser took a perfect line for one of about 90 kbit/s, and a screen shared later
// in the call stayed a slideshow. What the browser believes while people only talk does not depend on how fast the
// machine is.

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')

test.skip(({ browserName }) => browserName !== 'chromium', 'only Chromium says what it believes the line carries')

const opened: BrowserContext[] = []
test.afterEach(() => leaveAndClose(opened))

/** What the page's connection believes it can send, in kbit/s; 0 before it is up. */
function believedKbps(page: Page): Promise<number> {
  return page.evaluate(async () => {
    let kbps = 0
    for (const pc of window.__pcs) {
      for (const stat of (await pc.getStats()).values()) {
        if (stat.type === 'candidate-pair' && stat.nominated) kbps = Math.max(kbps, (stat.availableOutgoingBitrate ?? 0) / 1000)
      }
    }
    return Math.round(kbps)
  })
}

test('a member who only talks keeps the bandwidth a screen share will need', async ({ browser }) => {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] })
  opened.push(context)
  const page = await context.newPage()
  await page.goto('/')
  expect((await apiFetch(page, 'POST', '/api/auth/login', { username: ADMIN_USER, password: ADMIN_PASSWORD })).status).toBe(200)
  await page.reload()
  const name = `Estimate ${Date.now().toString(36)}`
  const created = await apiFetch(page, 'POST', '/api/admin/channels', { name, type: 'voice' })
  expect(created.status).toBe(201)
  await page.locator('[data-channel-type="voice"]', { hasText: name }).click()
  await expectTalkLive(page)
  await expect.poll(() => believedKbps(page), { message: 'the connection never said what it can send' }).toBeGreaterThan(0)

  // The first probes are answered within the first seconds; the lowest value of ten counts.
  let lowest = Infinity
  for (let second = 0; second < 10; second++) {
    await observeFor(page, 1000)
    lowest = Math.min(lowest, await believedKbps(page))
  }
  console.log(`[estimate] lowest while talking: ${lowest} kbit/s`)
  expect(lowest).toBeGreaterThan(1000)
  expect((await apiFetch(page, 'DELETE', `/api/admin/channels/${responseString(created, 'id')}`)).status).toBe(204)
})
