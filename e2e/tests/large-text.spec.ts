import type { Browser, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { apiFetch, awaitSettled, responseString } from './helpers'
import { signInApi } from './clipping/seed'

// A small phone with the text at 200 %: what has to be pressed stays inside the window and beside its neighbours.

const PHONE = { width: 320, height: 568 }

/** The header of the page shown: the one with the button for the channel list. */
const HEADER = 'header:has([data-testid="open-nav"])'

async function largeText(page: Page) {
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await awaitSettled(page)
}

/** Buttons of the elements that match, those that leave the window and pairs that cover each other. */
const crowding = (page: Page, selector: string, parts = 'button') => page.locator(selector).first().evaluate((root, wanted) => {
  const boxes = [...root.querySelectorAll(wanted)].map(b => ({ name: b.getAttribute('data-testid') ?? b.getAttribute('aria-label') ?? b.textContent.trim(), r: b.getBoundingClientRect() })).filter(b => b.r.width > 1)
  const outside = boxes.filter(b => b.r.left < -1 || b.r.right > innerWidth + 1 || b.r.top < -1 || b.r.bottom > innerHeight + 1).map(b => `${b.name} leaves the window`)
  const covered = boxes.flatMap((a, i) => boxes.slice(i + 1)
    .filter(b => Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left) > 1 && Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top) > 1)
    .map(b => `${a.name} covers ${b.name}`))
  return [...outside, ...covered]
}, parts)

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

test('headers and the "+" menu fit a phone with large text', async ({ browser }) => {
  const { context, page } = await phone(browser)
  for (const type of ['text', 'voice', 'forum']) {
    await page.goto(`/c/${await channel(page, type)}`)
    await expect(page.locator(HEADER).first()).toBeVisible()
    await largeText(page)
    expect(await crowding(page, HEADER), `${type} header`).toEqual([])
  }
  await page.goto(`/c/${await channel(page, 'text')}`)
  const plus = page.getByTestId('composer-plus')
  await expect(plus).toBeVisible()
  await largeText(page)
  await plus.click()
  await expect(page.getByRole('menu')).toBeVisible()
  await awaitSettled(page)
  const menu = await page.getByRole('menu').boundingBox()
  expect(menu!.x, 'the menu starts in the window').toBeGreaterThanOrEqual(0)
  expect(menu!.x + menu!.width, 'the menu ends in the window').toBeLessThanOrEqual(PHONE.width)
  await context.close()
})

test('at 100 % the channel topic keeps clear of the header buttons, and the forum toolbar at 200 %', async ({ browser }) => {
  const { context, page } = await phone(browser)
  await page.goto(`/c/${await channel(page, 'text')}`)
  await expect(page.locator(HEADER).first()).toBeVisible()
  await awaitSettled(page)
  expect(await crowding(page, HEADER), 'text header at 100 %').toEqual([])
  const title = page.getByRole('region', { name: 'Benachrichtigungen' }).locator('p > span').first()
  expect(await title.evaluate(el => el.getClientRects().length), 'the banner title stays on one line').toBe(1)
  await page.goto(`/c/${await channel(page, 'forum')}`)
  await expect(page.getByTestId('forum-toolbar')).toBeVisible()
  await largeText(page)
  const [search, sort] = await Promise.all([page.getByTestId('forum-search').boundingBox(), page.getByTestId('forum-sort-select').boundingBox()])
  const apart = search!.x + search!.width <= sort!.x + 1 || search!.y + search!.height <= sort!.y + 1
  expect(apart, `search ${JSON.stringify(search)} and sort ${JSON.stringify(sort)}`).toBe(true)
  expect(sort!.x + sort!.width, 'the sort control ends in the window').toBeLessThanOrEqual(PHONE.width + 1)
  await context.close()
})

test('the slow mode chip in a phone\'s header covers no button', async ({ browser }) => {
  const { context, page } = await phone(browser)
  const id = await channel(page, 'text')
  expect((await apiFetch(page, 'PATCH', `/api/admin/channels/${id}`, { slow_mode_seconds: 30 })).status).toBe(200)
  for (const width of [390, 320]) {
    for (const large of [false, true]) {
      await page.setViewportSize({ width, height: 640 })
      await page.goto(`/c/${id}`)
      await expect(page.getByTestId('slow-mode-chip')).toBeVisible()
      if (large) await largeText(page)
      else await awaitSettled(page)
      expect(await crowding(page, HEADER, 'button, [data-testid="slow-mode-chip"]'), `${width} px${large ? ', text at 200 %' : ''}`).toEqual([])
    }
  }
  await context.close()
})
