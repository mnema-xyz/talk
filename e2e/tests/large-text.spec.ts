import type { Browser, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { apiFetch, awaitSettled, responseString, suiteMember } from './helpers'
import { signInApi } from './clipping/seed'

// A small phone with the text at 200 %: what has to be pressed stays inside the window and beside its neighbours.

const PHONE = { width: 320, height: 568 }

/** The header of the page shown: the one with the button for the channel list. */
const HEADER = 'header:has([data-testid="open-nav"])'
/** The same header on a desktop, where there is no button for the channel list. */
const HEADER_WIDE = 'header:has([data-testid="channel-menu-button"])'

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

// The narrow desktop windows, with the member list open: the chips beside a long name and a topic stay clear of the buttons.
for (const locale of ['de', 'en']) {
  test(`the header chips cover no button on a desktop, ${locale}`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale })
    const page = await context.newPage()
    await signInApi(page)
    await apiFetch(page, 'PUT', '/api/users/me/locale', { locale })
    for (const name of ['plan', 'a-long-channel-name-for-the-evening']) {
      const res = await apiFetch(page, 'POST', '/api/admin/channels', { name: `${name}-${Date.now().toString(36)}`, type: 'text', topic: 'A topic that is longer than any header' })
      expect(res.status).toBe(201)
      const id = responseString(res, 'id')
      expect((await apiFetch(page, 'PATCH', `/api/admin/channels/${id}`, { slow_mode_seconds: 30 })).status).toBe(200)
      for (const deletes of [false, true]) {
        if (deletes) expect((await apiFetch(page, 'PUT', `/api/admin/channels/${id}/auto-delete`, { hours: 168 })).status).toBe(200)
        for (const width of [1024, 1152, 1280]) {
          await page.setViewportSize({ width, height: 720 })
          await page.goto(`/c/${id}`)
          await expect(page.getByTestId('slow-mode-chip')).toBeVisible()
          if (deletes) await expect(page.getByTestId('auto-delete-chip')).toBeVisible()
          await expect(page.getByTestId('channel-menu-button')).toBeVisible()
          await awaitSettled(page)
          const parts = 'button, [data-testid="slow-mode-chip"], [data-testid="auto-delete-chip"]'
          expect(await crowding(page, HEADER_WIDE, parts), `${name}, ${width} px${deletes ? ', with auto-delete' : ''}`).toEqual([])
        }
      }
    }
    await context.close()
  })
}

// Slow mode holds a member back, and the header has no room for the time: the line under the field says it, in full.
test('the slow mode wait can be read on a phone with large text', async ({ browser }) => {
  const owner = await phone(browser)
  const id = await channel(owner.page, 'text')
  expect((await apiFetch(owner.page, 'PATCH', `/api/admin/channels/${id}`, { slow_mode_seconds: 600 })).status).toBe(200)
  const context = await browser.newContext({ viewport: { width: 390, height: 700 }, hasTouch: true, locale: 'de-DE' })
  const page = await context.newPage()
  await page.goto('/')
  if (suiteMember.registered) {
    expect((await apiFetch(page, 'POST', '/api/auth/login', { username: suiteMember.username, password: suiteMember.password })).status).toBe(200)
  } else {
    const invite = await apiFetch(owner.page, 'POST', '/api/admin/invites', { max_uses: 1 })
    expect((await apiFetch(page, 'POST', '/api/auth/register', { username: suiteMember.username, password: suiteMember.password, invite_code: responseString(invite, 'code') })).status).toBe(201)
    suiteMember.registered = true
  }
  await apiFetch(page, 'PUT', '/api/users/me/locale', { locale: 'de' })
  // Sent from the page, so that it knows it has to wait.
  await page.goto(`/c/${id}`)
  const composer = page.getByTestId('chat-composer').getByRole('textbox')
  await composer.fill('one')
  await page.getByTestId('chat-composer').getByRole('button', { name: 'Senden' }).click()
  const line = page.getByTestId('composer-limit')
  await expect(line).toBeVisible()
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 700 })
    await largeText(page)
    const box = await line.boundingBox()
    expect(box!.x, `${width} px: the line starts in the window`).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width, `${width} px: the line ends in the window`).toBeLessThanOrEqual(width + 1)
    expect(await line.evaluate(el => el.scrollWidth - el.clientWidth), `${width} px: nothing of it is cut`).toBeLessThanOrEqual(1)
  }
  await context.close()
  await owner.context.close()
})

/** Puts a notice on the page through the app's own store. */
async function notice(page: Page, text: string, action?: string) {
  await page.evaluate(({ text, action }) => {
    type Toasts = { push: (toast: object) => void }
    const app = (document.querySelector('#app') as unknown as { __vue_app__: { config: { globalProperties: { $pinia: { _s: Map<string, Toasts> } } } } }).__vue_app__
    app.config.globalProperties.$pinia._s.get('toast')!.push({ type: 'error', text, action: action ? { label: action, onClick: () => {} } : null })
  }, { text, action })
}

/** The words of an element that are broken over more than one line. */
const brokenWords = (el: Element) => [...el.textContent.matchAll(/\S+/g)].filter(word => {
  const range = document.createRange()
  range.setStart(el.firstChild!, word.index)
  range.setEnd(el.firstChild!, word.index + word[0].length)
  return new Set([...range.getClientRects()].map(r => Math.round(r.top))).size > 1
}).map(word => word[0])

test('notices on a phone with large text keep their words whole, stay on screen and can be closed', async ({ browser }) => {
  const { context, page } = await phone(browser)
  await page.goto(`/c/${await channel(page, 'text')}`)
  await expect(page.getByTestId('composer-plus')).toBeVisible()
  await largeText(page)
  const first = 'Nicht gesendet: Du bist hier nicht mehr angemeldet. Lade die Seite neu.'
  await notice(page, first)
  await notice(page, 'Aus deinen gespeicherten Nachrichten entfernt.', 'Rückgängig')
  const notices = page.locator('[data-toast]')
  await expect(notices).toHaveCount(2)
  await awaitSettled(page)
  for (const toast of await notices.all()) {
    const box = (await toast.boundingBox())!
    expect(box.y + box.height, 'the notice ends on screen').toBeLessThanOrEqual(PHONE.height)
    const text = toast.locator('.text-mnema-text').first()
    expect((await text.boundingBox())!.width, 'the text has the width of the box').toBeGreaterThan(box.width - 48)
    expect(await text.evaluate(brokenWords)).toEqual([])
    const close = (await toast.getByRole('button', { name: 'Schließen' }).boundingBox())!
    expect(Math.min(close.width, close.height), 'the X can be touched').toBeGreaterThanOrEqual(44)
  }
  await notices.filter({ hasText: first }).getByRole('button', { name: 'Schließen' }).click()
  await notices.getByRole('button', { name: 'Schließen' }).click()
  await expect(notices).toHaveCount(0)
  await context.close()
})
