import { test, expect } from './fixtures'
import type { Locator, Page } from '@playwright/test'
import { apiFetch, awaitSettled, responseString } from './helpers'
import { signInApi } from './clipping/seed'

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
