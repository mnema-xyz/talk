import type { Browser, BrowserContext, Page } from '@playwright/test'
import { apiFetch, responseString, suiteMember, leaveTalks, audioDecodedIn, leaveAndClose } from './helpers'
import { test, expect } from './fixtures'

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')

const suffix = Date.now().toString(36)

// The e2e build (MNEMA_E2E=1) lets a page shorten the media key lifetimes; a
// release build ignores this value. See web/src/lib/media/lifetime.ts.
// The server takes the renewal of a member's key at most once a minute.
const renewSoon = (page: Page) => page.addInitScript(() => {
  (window as unknown as { __MNEMA_MEDIA_TIMING__: unknown }).__MNEMA_MEDIA_TIMING__ = { rotateMs: 62_000, rotateJitterMs: 0, maintenanceMs: 250 }
})

async function signIn(page: Page, username: string, password: string) {
  await page.goto('/')
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Benutzername').fill(username)
  await dialog.getByLabel('Passwort').fill(password)
  await dialog.getByRole('button', { name: 'Anmelden' }).click()
  await expect(dialog).toBeHidden()
}


// The safety code names the keys of the current epoch, so it changes with
// every new epoch. Null while the member holds no group.
async function safetyCode(page: Page): Promise<string | null> {
  await page.getByTestId('voice-panel-ping').click()
  const text = await page.getByTestId('media-safety-code').textContent({ timeout: 1500 }).catch(() => null)
  await page.keyboard.press('Escape')
  return text && /^\d{5} \d{5} \d{5} \d{5}$/.test(text) ? text : null
}

const opened: BrowserContext[] = []

async function setup(browser: Browser, channel: string) {
  const contexts = await Promise.all([0, 1].map(() => browser.newContext({ permissions: ['microphone', 'camera'] })))
  opened.push(...contexts)
  const [adminCtx, memberCtx] = contexts as [typeof contexts[0], typeof contexts[0]]
  const admin = await adminCtx.newPage()
  const member = await memberCtx.newPage()
  await signIn(admin, ADMIN_USER, ADMIN_PASSWORD)
  expect((await apiFetch(admin, 'POST', '/api/admin/channels', { name: channel, type: 'voice' })).status).toBe(201)
  if (suiteMember.registered) {
    await signIn(member, suiteMember.username, suiteMember.password)
  } else {
    await member.goto('/')
    const invite = await apiFetch(admin, 'POST', '/api/admin/invites', { max_uses: 1 })
    expect((await apiFetch(member, 'POST', '/api/auth/register', { username: suiteMember.username, password: suiteMember.password, invite_code: responseString(invite, 'code') })).status).toBe(201)
    suiteMember.registered = true
  }
  await renewSoon(admin)
  await renewSoon(member)
  await admin.reload()
  await member.reload()
  const sidebarVoice = (page: Page) => page.locator('[data-channel-type="voice"]', { hasText: channel })
  await sidebarVoice(admin).click()
  await sidebarVoice(member).click()
  for (const page of [admin, member]) {
    await expect.poll(() => page.evaluate(() => window.__pcs.at(-1)?.connectionState), { timeout: 20_000 }).toBe('connected')
  }
  return { adminCtx, memberCtx, pages: [admin, member] }
}

const hearEachOther = async (pages: Page[]) => {
  for (const page of pages) {
    const before = await audioDecodedIn(page)
    await expect.poll(() => audioDecodedIn(page), { timeout: 20_000 }).toBeGreaterThan(before)
  }
}

async function sameCode(pages: Page[], not: string | null = null) {
  let agreed: string | null = null
  await expect.poll(async () => {
    const codes = [await safetyCode(pages[0] as Page), await safetyCode(pages[1] as Page)]
    const [one, two] = codes
    agreed = one && one === two && one !== not ? one : null
    return agreed
  }, { timeout: 100_000 }).not.toBeNull()
  return agreed as unknown as string
}

test.describe.configure({ mode: 'serial' })
test.afterEach(() => leaveAndClose(opened))

test('the media key is renewed on its own and audio keeps flowing across it', async ({ browser }) => {
  test.setTimeout(300_000)
  const { adminCtx, memberCtx, pages } = await setup(browser, `Rotate ${suffix}`)
  await hearEachOther(pages)
  const connections = await pages[0]?.evaluate(() => window.__pcs.length)
  // Each of the two renews its key once: both agree on each new code and hear each other.
  let code = await sameCode(pages)
  for (let i = 0; i < 2; i++) {
    code = await sameCode(pages, code)
    await hearEachOther(pages)
  }
  // No reconnect was needed for any of it.
  expect(await pages[0]?.evaluate(() => window.__pcs.length)).toBe(connections)
  await leaveTalks(pages)
  await adminCtx.close()
  await memberCtx.close()
})
