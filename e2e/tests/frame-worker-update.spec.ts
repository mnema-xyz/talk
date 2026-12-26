import type { BrowserContext, Page } from '@playwright/test'
import { apiFetch, audioDecodedIn, awaitApiBudget, expectTalkLive, leaveAndClose, responseString, suiteMember } from './helpers'
import { test, expect } from './fixtures'

// An open page fetches and keeps the media frame worker once it starts, so a server
// update that drops the old hashed asset cannot stop it from joining a Talk later.
// A passing bad answer at start-up (such as an HTML maintenance fallback) must be
// refused without blocking later joins once the server serves the script again.

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')

const opened: BrowserContext[] = []
test.afterEach(() => leaveAndClose(opened))

async function twoSignedInMembers(
  newContext: () => Promise<BrowserContext>,
  beforeMemberReload?: (member: Page) => Promise<void>,
): Promise<[Page, Page]> {
  const ownerCtx = await newContext()
  const memberCtx = await newContext()
  opened.push(ownerCtx, memberCtx)
  const owner = await ownerCtx.newPage()
  const member = await memberCtx.newPage()

  await owner.goto('/')
  expect((await apiFetch(owner, 'POST', '/api/auth/login', { username: ADMIN_USER, password: ADMIN_PASSWORD })).status).toBe(200)
  await awaitApiBudget(owner)
  await owner.reload()

  await member.goto('/')
  if (suiteMember.registered) {
    expect((await apiFetch(member, 'POST', '/api/auth/login', { username: suiteMember.username, password: suiteMember.password })).status).toBe(200)
  } else {
    const invite = await apiFetch(owner, 'POST', '/api/admin/invites', { max_uses: 1 })
    expect((await apiFetch(member, 'POST', '/api/auth/register', {
      username: suiteMember.username,
      password: suiteMember.password,
      invite_code: responseString(invite, 'code'),
    })).status).toBe(201)
    suiteMember.registered = true
  }
  if (beforeMemberReload) await beforeMemberReload(member)
  else await member.reload()
  return [owner, member]
}

async function talkTogether(owner: Page, member: Page, prefix: string) {
  const name = `${prefix} ${Date.now().toString(36)}`
  expect((await apiFetch(owner, 'POST', '/api/admin/channels', { name, type: 'voice' })).status).toBe(201)
  for (const page of [owner, member]) {
    await page.locator('[data-channel-type="voice"]', { hasText: name }).click()
    await expectTalkLive(page)
  }
}

const SECOND = 48_000

test('an open page joins a Talk and is heard after the frame worker disappears from the server', async ({ browser }) => {
  const [owner, member] = await twoSignedInMembers(
    () => browser.newContext({ permissions: ['microphone'] }),
    async (page) => {
      const workerFetched = page.waitForResponse(
        res => res.url().includes('/assets/mediaFrameWorker') && res.status() === 200,
      )
      await page.reload()
      await (await workerFetched).finished()
    },
  )

  let afterUpdateRequests = 0
  await member.context().route('**/assets/mediaFrameWorker*', async (route) => {
    afterUpdateRequests++
    await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' })
  })

  await talkTogether(owner, member, 'KeepWorker')
  await expect.poll(() => audioDecodedIn(member), { timeout: 20_000, message: 'the member hears the owner' }).toBeGreaterThan(SECOND)
  await expect.poll(() => audioDecodedIn(owner), { timeout: 20_000, message: 'the owner hears the member' }).toBeGreaterThan(SECOND)
  expect(afterUpdateRequests).toBe(0)
})

test('a passing HTML fallback at start-up does not block a later Talk join', async ({ browser }) => {
  let requests = 0
  const [owner, member] = await twoSignedInMembers(
    () => browser.newContext({ permissions: ['microphone'] }),
    async (page) => {
      await page.context().route('**/assets/mediaFrameWorker*', async (route) => {
        requests++
        if (requests === 1) {
          await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: '<!doctype html><html><body>Updating</body></html>',
          })
          return
        }
        await route.continue()
      })
      const firstAttempt = page.waitForResponse(res => res.url().includes('/assets/mediaFrameWorker'))
      await page.reload()
      await (await firstAttempt).finished()
    },
  )

  await talkTogether(owner, member, 'RetryWorker')
  await expect.poll(() => audioDecodedIn(member), { timeout: 20_000, message: 'the member hears the owner' }).toBeGreaterThan(SECOND)
  await expect.poll(() => audioDecodedIn(owner), { timeout: 20_000, message: 'the owner hears the member' }).toBeGreaterThan(SECOND)
  expect(requests).toBeGreaterThanOrEqual(2)
})
