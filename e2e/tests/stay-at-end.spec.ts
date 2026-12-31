import { test, expect } from './fixtures'
import type { Browser, Locator, Page } from '@playwright/test'
import { apiFetch, awaitSettled, responseString } from './helpers'
import { signInApi } from './clipping/seed'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// A list that is read at its end stays there while a message in it grows, and a
// reader who scrolled up is left where they are. Growth is made by an edit.

const fromEnd = (list: Locator) => list.evaluate(el => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight))
const top = (list: Locator) => list.evaluate(el => Math.round(el.scrollTop))
const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n')

async function post(page: Page, channel: string, content: string, parent?: string) {
  const res = await apiFetch(page, 'POST', `/api/channels/${channel}/messages`, { content, ...(parent ? { parent_id: parent } : {}) })
  expect(res.status).toBe(201)
  return responseString(res, 'id')
}

async function grows(page: Page, list: Locator, channel: string, message: string) {
  expect(await list.evaluate(el => el.scrollHeight - el.clientHeight), 'a list that scrolls').toBeGreaterThan(300)
  const edit = async (content: string) => {
    expect((await apiFetch(page, 'PUT', `/api/channels/${channel}/messages/${message}`, { content })).status).toBe(200)
    await expect(list.getByText(content.split('\n').at(-1)!, { exact: false }).last()).toBeAttached()
    await awaitSettled(page)
  }
  await expect.poll(() => fromEnd(list)).toBeLessThanOrEqual(4)
  await edit(`${lines(12)}\nfirst growth`)
  await expect.poll(() => fromEnd(list), 'stays at the end').toBeLessThanOrEqual(4)
  await list.evaluate(el => { el.scrollTop -= 200 })
  await awaitSettled(page)
  const read = await top(list)
  await edit(`${lines(24)}\nsecond growth`)
  expect(await top(list), 'a reader who scrolled up is left there').toBe(read)
}

test('the channel and the thread stay at their end while a message in them grows', async ({ page }) => {
  await signInApi(page)
  const channel = responseString(await apiFetch(page, 'POST', '/api/admin/channels', { name: `at-end-${Date.now().toString(36)}`, type: 'text' }), 'id')
  const root = await post(page, channel, 'the first message, with a thread')
  for (let i = 0; i < 20; i++) await post(page, channel, `filler ${i}`)
  for (let i = 0; i < 20; i++) await post(page, channel, `reply ${i}`, root)
  const last = await post(page, channel, 'the last message')
  const lastReply = await post(page, channel, 'the last reply', root)

  await page.goto(`/c/${channel}`)
  const messages = page.locator('.msg-list')
  await expect(messages.getByText('the last message')).toBeInViewport()
  await grows(page, messages, channel, last)

  await page.goto(`/c/${channel}/t/${root}`)
  const replies = page.locator('aside [data-reply-id]').last().locator('xpath=..')
  await expect(page.getByText('the last reply')).toBeInViewport()
  await grows(page, replies, channel, lastReply)
})

// The server under test has no transcriber: it says it has one, and the answer to "Show text" is made here.
const RECORDING = [...readFileSync(fileURLToPath(new URL('../../internal/voicefile/testdata/chromium.webm', import.meta.url)))]
const SPOKEN = `Here is where it starts. ${'And then there is still more to say about the evening. '.repeat(20)}`

/** A phone's page at the end of a channel whose newest message is a voice message; "Show text" answers at once with `words`. */
async function atAVoiceMessage(browser: Browser, words: string, height = 700, after = 8) {
  const context = await browser.newContext({ viewport: { width: 390, height } })
  const page = await context.newPage()
  await signInApi(page)
  const channel = responseString(await apiFetch(page, 'POST', '/api/admin/channels', { name: `long-text-${Date.now().toString(36)}`, type: 'text' }), 'id')
  for (let i = 0; i < 12; i++) await post(page, channel, `before ${i}`)
  const status = await page.evaluate(async ({ channel, bytes }) => {
    const form = new FormData()
    form.append('peaks', btoa(String.fromCharCode(...new Uint8Array(64))))
    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'audio/webm' }), 'voice.webm')
    return (await fetch(`/api/channels/${channel}/voice-messages`, { method: 'POST', body: form })).status
  }, { channel, bytes: RECORDING })
  expect(status).toBe(201)
  await page.route('**/api/health', async route => {
    const response = await route.fetch()
    const health = await response.json() as { features: string[] }
    await route.fulfill({ response, json: { ...health, features: [...health.features, 'messages.voice_text'] } })
  })
  // Answered inside the page: a request that goes through the test is never as quick as a server next door.
  // Without the banner that offers notifications: the low windows here have no room for it.
  await page.addInitScript(() => { Object.defineProperty(Notification, 'permission', { get: () => 'denied' }) })
  await page.addInitScript(({ text, after }) => {
    const real = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (!url.endsWith('/voice-text')) return real(input, init)
      const answer = new Response(JSON.stringify({ state: 'done', text }), { headers: { 'Content-Type': 'application/json' } })
      return new Promise(resolve => { setTimeout(() => { resolve(answer) }, after) })
    }
  }, { text: words, after })

  await page.goto(`/c/${channel}`)
  const list = page.locator('.msg-list')
  await expect.poll(() => fromEnd(list)).toBeLessThanOrEqual(4)
  const list0 = await list.boundingBox()
  const message = await page.locator('[data-voice-text-show]').evaluate(el => el.closest('[data-msg-id]')!.getBoundingClientRect().top)
  await page.locator('[data-voice-text-show]').click()
  await expect(page.locator('[data-voice-words]')).toBeVisible()
  await awaitSettled(page)
  return { context, list, words: page.locator('[data-voice-words]'), beganAbove: message < list0!.y }
}

test('the text of a long voice message opens at its first line on a phone', async ({ browser }) => {
  const { context, list, words } = await atAVoiceMessage(browser, SPOKEN)
  const view = await list.boundingBox()
  const text = await words.boundingBox()
  expect(text!.height, 'a text of twenty lines and more').toBeGreaterThan(20 * 16)
  // Its first line is inside the list, and the list went on towards the end.
  expect(text!.y).toBeGreaterThanOrEqual(view!.y - 1)
  expect(text!.y + 20).toBeLessThanOrEqual(view!.y + view!.height)
  await context.close()
})

// In a list as low as the chat of a Talk the message begins above the view before its text is there.
test('a long text opens at its first line in a low list too', async ({ browser }) => {
  const { context, list, words, beganAbove } = await atAVoiceMessage(browser, SPOKEN, 260)
  expect(beganAbove, 'the message begins above the view before its text is there').toBe(true)
  const view = await list.boundingBox()
  const text = await words.boundingBox()
  expect(text!.y).toBeGreaterThanOrEqual(view!.y - 1)
  expect(text!.y + 20).toBeLessThanOrEqual(view!.y + view!.height)
  await context.close()
})

// The text is there before the list has heard of its own move to the row that says it is waiting.
test('a short text that comes at once leaves the list at its end', async ({ browser }) => {
  // Which of these delays falls between the row that says it is waiting and the list hearing of its move there
  // depends on the machine.
  for (const after of [0, 4, 8, 12, 16, 24]) {
    const { context, list } = await atAVoiceMessage(browser, 'See you at nine.', 700, after)
    await expect.poll(() => fromEnd(list), { timeout: 2000, message: `answer after ${after} ms` }).toBeLessThanOrEqual(4)
    await context.close()
  }
})
