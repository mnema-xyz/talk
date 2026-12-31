import type { Browser, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { apiFetch, awaitSettled, responseString } from './helpers'
import { signInApi } from './clipping/seed'

// A small phone with the text at 200 %: what has to be pressed stays inside the window.

const PHONE = { width: 320, height: 568 }

async function largeText(page: Page) {
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await awaitSettled(page)
}

/** A phone's page, signed in, in German, where notifications have not been asked for yet: the banner that offers them is shown. */
async function phone(browser: Browser) {
  const context = await browser.newContext({ viewport: PHONE, hasTouch: true, locale: 'de-DE' })
  await context.addInitScript(() => { Object.defineProperty(Notification, 'permission', { get: () => 'default' }) })
  const page = await context.newPage()
  await signInApi(page)
  await apiFetch(page, 'PUT', '/api/users/me/locale', { locale: 'de' })
  return { context, page }
}

async function channel(page: Page, type: string) {
  const res = await apiFetch(page, 'POST', '/api/admin/channels', { name: `large-text-${type}-${Date.now().toString(36)}`, type, topic: 'A topic that is longer than any phone' })
  expect(res.status).toBe(201)
  return responseString(res, 'id')
}

test('the composer stays on screen under the notification banner on a phone with large text', async ({ browser }) => {
  const { context, page } = await phone(browser)
  await page.goto(`/c/${await channel(page, 'text')}`)
  await expect(page.getByTestId('composer-plus')).toBeVisible()
  await largeText(page)
  await expect(page.getByRole('region', { name: 'Benachrichtigungen' })).toBeVisible()
  const composer = await page.getByTestId('chat-composer').boundingBox()
  expect(composer!.y + composer!.height, 'the composer ends on screen under the banner').toBeLessThanOrEqual(PHONE.height + 1)
  await context.close()
})
