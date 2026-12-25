import type { Browser, BrowserContext, Page } from '@playwright/test'
import { apiFetch, responseString, responseUserId, suiteMember, leaveAndClose, expectTalkLive, audioDecodedIn, observeFor } from './helpers'
import { test, expect } from './fixtures'

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')

const suffix = Date.now().toString(36)
// Each test has its own Talk and its own third member.
let run = 0
let channel = ''

// What a member sees of a Talk they cannot hear. The split is forced, not waited for: the commits that
// carry the keys are held back from one member while another one reloads, which changes the keys. So that
// member keeps receiving frames that it cannot open. A server that skips a message does it openly, by the
// number the message had; here the numbers are closed up, or the page would connect again at once.

interface Member { page: Page, id: string, name: string }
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

async function newMember(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] })
  opened.push(context)
  return context.newPage()
}

/** Three members: the Owner, the suite's member and a third one made for this spec. */
async function threeMembers(browser: Browser): Promise<Member[]> {
  run += 1
  channel = `Unreadable ${suffix} ${run}`
  const [owner, second, third] = [await newMember(browser), await newMember(browser), await newMember(browser)] as [Page, Page, Page]
  await signIn(owner, ADMIN_USER, ADMIN_PASSWORD)
  expect((await apiFetch(owner, 'POST', '/api/admin/channels', { name: channel, type: 'voice' })).status).toBe(201)
  if (suiteMember.registered) {
    await signIn(second, suiteMember.username, suiteMember.password)
  } else {
    await second.goto('/')
    const invite = await apiFetch(owner, 'POST', '/api/admin/invites', { max_uses: 1 })
    expect((await apiFetch(second, 'POST', '/api/auth/register', { username: suiteMember.username, password: suiteMember.password, invite_code: responseString(invite, 'code') })).status).toBe(201)
    suiteMember.registered = true
  }
  const thirdName = `third_${suffix}_${run}`
  const thirdPassword = `pw-${suffix}-third-1234`
  const invite = await apiFetch(owner, 'POST', '/api/admin/invites', { max_uses: 1 })
  await third.goto('/')
  expect((await apiFetch(third, 'POST', '/api/auth/register', { username: thirdName, password: thirdPassword, invite_code: responseString(invite, 'code') })).status).toBe(201)
  const members = await Promise.all([[owner, ADMIN_USER], [second, suiteMember.username], [third, thirdName]].map(async ([page, name]) => ({
    page: page as Page, name: name as string, id: responseUserId(await apiFetch(page as Page, 'GET', '/api/auth/me')),
  })))
  return members.sort((a, b) => (a.id < b.id ? -1 : 1))
}

const row = (page: Page) => page.locator('[data-channel-type="voice"]', { hasText: channel })
const tileOf = (page: Page, id: string) => page.locator(`[data-participant-tile][data-user-id="${id}"]`)

interface Hold { first: Member, second: Member, victim: Member, hold: (on: boolean) => Promise<void> }

/** Three members in a Talk; the one with the highest id can have the keys held back. */
async function heldBack(browser: Browser): Promise<Hold> {
  const [first, second, victim] = await threeMembers(browser) as [Member, Member, Member]
  let holdKeys = false
  await victim.page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer()
    let heldBefore = 0
    ws.onMessage(message => server.send(message))
    server.onMessage((message) => {
      const event = JSON.parse(String(message)) as { type?: string, payload?: { n?: number } }
      const n = event.payload?.n
      if (!event.type?.startsWith('media_') || n === undefined) return ws.send(message)
      if (n === 1) heldBefore = 0
      if (holdKeys && event.type === 'media_commit') heldBefore++
      else ws.send(JSON.stringify({ ...event, payload: { ...event.payload, n: n - heldBefore } }))
    })
  })
  for (const member of [first, second, victim]) await member.page.reload()
  for (const member of [first, second, victim]) {
    await row(member.page).click()
    await expectTalkLive(member.page)
  }
  for (const member of [first, second]) {
    await expect(tileOf(victim.page, member.id)).toBeVisible()
    const before = await audioDecodedIn(victim.page)
    await expect.poll(() => audioDecodedIn(victim.page), { timeout: 20_000 }).toBeGreaterThan(before)
  }
  await expect(victim.page.getByTestId('tile-unreadable')).toHaveCount(0)
  await expect(victim.page.getByTestId('talk-unreadable-notice')).toHaveCount(0)
  const hold = async (on: boolean) => {
    holdKeys = on
    if (on) await second.page.reload()
  }
  return { first, second, victim, hold }
}

test('a member who cannot hear the others is told on their tiles, then offered to join again', async ({ browser }) => {
  test.setTimeout(240_000)
  const { first, second, victim, hold } = await heldBack(browser)
  await hold(true)
  // After a few seconds the tiles of the members they cannot hear say so, without a speaking ring.
  for (const member of [first, second]) {
    const tile = tileOf(victim.page, member.id)
    await expect(tile.getByTestId('tile-unreadable')).toHaveText('Verbindung wird neu aufgebaut', { timeout: 45_000 })
    await expect(tile.locator('[data-tile-frame]')).not.toHaveClass(/ring-mnema-accent/)
  }
  // It goes on sending under the old keys for a moment only, and is told so. The others hold those for half a minute, so
  // whether its tile there says anything is a matter of seconds; the tiles of those who hear each other never do.
  await expect(victim.page.getByText('Die anderen hören und sehen dich gerade nicht')).toBeVisible({ timeout: 45_000 })
  await expect(tileOf(first.page, second.id).getByTestId('tile-unreadable')).toHaveCount(0)
  // After 15 s the cut-off member is offered to join again; the others, who miss only one of two, are not.
  const notice = victim.page.getByTestId('talk-unreadable-notice')
  await expect(notice).toBeVisible({ timeout: 45_000 })
  await expect(victim.page.getByTestId('talk-unreadable-rejoin')).toBeVisible()
  await expect(first.page.getByTestId('talk-unreadable-notice')).toHaveCount(0)

  // Joining again, with the keys reaching them, ends both.
  await hold(false)
  await victim.page.getByTestId('talk-unreadable-rejoin').click()
  await expectTalkLive(victim.page)
  await expect(notice).toHaveCount(0, { timeout: 45_000 })
  await expect(victim.page.getByTestId('tile-unreadable')).toHaveCount(0)
  await expect(first.page.getByTestId('tile-unreadable')).toHaveCount(0, { timeout: 30_000 })
  const before = await audioDecodedIn(victim.page)
  await expect.poll(() => audioDecodedIn(victim.page), { timeout: 30_000 }).toBeGreaterThan(before)
})

test('after a rejoin that did not help the notice only says who does not arrive, and it can be closed', async ({ browser }) => {
  test.setTimeout(300_000)
  const { first, victim, hold } = await heldBack(browser)
  await hold(true)
  const notice = victim.page.getByTestId('talk-unreadable-notice')
  await expect(victim.page.getByTestId('talk-unreadable-rejoin')).toBeVisible({ timeout: 60_000 })
  // The keys are still held back: joining again does not help.
  await victim.page.getByTestId('talk-unreadable-rejoin').click()
  await expectTalkLive(victim.page)
  await expect(notice).toContainText('kommt nicht an', { timeout: 90_000 })
  await expect(victim.page.getByTestId('talk-unreadable-rejoin')).toHaveCount(0)
  // Long enough, the tiles stop promising a repair.
  await expect(tileOf(victim.page, first.id).getByTestId('tile-unreadable')).toHaveText('Ton kommt nicht an', { timeout: 90_000 })
  await victim.page.getByTestId('talk-unreadable-close').click()
  await expect(notice).toHaveCount(0)
  await observeFor(victim.page, 20_000)
  await expect(notice).toHaveCount(0)
  // Heard again: everything goes.
  await hold(false)
  await victim.page.getByRole('button', { name: 'Verlassen' }).first().click()
  await row(victim.page).click()
  await expectTalkLive(victim.page)
  await expect(victim.page.getByTestId('tile-unreadable')).toHaveCount(0, { timeout: 60_000 })
})
