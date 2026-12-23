import type { Browser, BrowserContext, Page } from '@playwright/test'
import { apiFetch, responseString, responseUserId, suiteMember, leaveAndClose, expectTalkLive, observeFor } from './helpers'
import { test, expect } from './fixtures'

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')

const suffix = Date.now().toString(36)
const CHANNEL = `Hostile ${suffix}`

// A member who really sends garbage: well-formed frames that carry a signature of the wrong key, so that every
// other member can tell they are media frames and cannot open them. Switched on at run time (window.__garbage);
// it takes effect with the next change of the keys, which this build makes every few seconds.
const garbageSender = () => {
  const w = window as unknown as { __garbage?: boolean, __decoy?: CryptoKey }
  void crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']).then((pair) => { w.__decoy = (pair as CryptoKeyPair).privateKey })
  const post = MessagePort.prototype.postMessage
  MessagePort.prototype.postMessage = function (this: MessagePort, message: unknown, ...rest: unknown[]) {
    const m = message as { type?: string, key?: Record<string, unknown> } | null
    const swapped = w.__garbage && w.__decoy && m?.type === 'key' && m.key ? { ...m, key: { ...m.key, signer: w.__decoy } } : message
    return (post as (this: MessagePort, ...a: unknown[]) => void).call(this, swapped, ...rest)
  } as typeof MessagePort.prototype.postMessage
}
const rotateOften = () => {
  (window as unknown as { __MNEMA_MEDIA_TIMING__: unknown }).__MNEMA_MEDIA_TIMING__ = { rotateMs: 4000, rotateJitterMs: 500, absentMs: 3_600_000, heartbeatMs: 1000, maintenanceMs: 250 }
}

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

async function fiveMembers(browser: Browser): Promise<Member[]> {
  const members: Member[] = []
  let owner: Page | null = null
  for (let i = 0; i < 5; i++) {
    const context = await browser.newContext({ permissions: ['microphone', 'camera'] })
    opened.push(context)
    await context.addInitScript(rotateOften)
    await context.addInitScript(garbageSender)
    const page = await context.newPage()
    let name = ADMIN_USER
    if (i === 0) {
      await signIn(page, ADMIN_USER, ADMIN_PASSWORD)
      owner = page
      expect((await apiFetch(page, 'POST', '/api/admin/channels', { name: CHANNEL, type: 'voice' })).status).toBe(201)
    } else if (i === 1 && suiteMember.registered) {
      name = suiteMember.username
      await signIn(page, name, suiteMember.password)
    } else {
      name = i === 1 ? suiteMember.username : `hostile${i}_${suffix}`
      const password = i === 1 ? suiteMember.password : `pw-${suffix}-${i}-4321`
      const invite = await apiFetch(owner as Page, 'POST', '/api/admin/invites', { max_uses: 1 })
      await page.goto('/')
      expect((await apiFetch(page, 'POST', '/api/auth/register', { username: name, password, invite_code: responseString(invite, 'code') })).status).toBe(201)
      if (i === 1) suiteMember.registered = true
    }
    members.push({ page, name, id: responseUserId(await apiFetch(page, 'GET', '/api/auth/me')) })
    await page.reload()
  }
  return members
}

const tileOf = (page: Page, id: string) => page.locator(`[data-participant-tile][data-user-id="${id}"]`)
const flaggedTiles = (page: Page) => page.locator('[data-participant-tile]:has([data-testid="tile-unreadable"])').evaluateAll(tiles => tiles.map(tile => tile.getAttribute('data-user-id')))

/** Looks at the good members' pages every 2 s: only the hostile members' tiles may be flagged, and nobody is invited to anything. */
async function watchOthers(good: Member[], hostile: Member[], seconds: number) {
  const allowed = new Set(hostile.map(member => member.id))
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    for (const member of good) {
      for (const id of await flaggedTiles(member.page)) expect(allowed.has(id ?? ''), `${member.name} flags a member who is not hostile`).toBe(true)
      await expect(member.page.getByTestId('talk-unreadable-notice')).toHaveCount(0)
      await expect(member.page.getByTestId('talk-unreadable-rejoin')).toHaveCount(0)
      await expect(member.page.getByTestId('talk-leave')).toHaveCount(1)
    }
    await observeFor(good[0]?.page as Page, 2000)
  }
}

test('one hostile member of five, then two: nobody but their tiles changes and nobody is invited to leave', async ({ browser }) => {
  test.setTimeout(420_000)
  const members = await fiveMembers(browser)
  for (const member of members) {
    await member.page.locator('[data-channel-type="voice"]', { hasText: CHANNEL }).click()
    await expectTalkLive(member.page)
  }
  const [h1, h2, ...good] = [members[3], members[4], members[0], members[1], members[2]] as [Member, Member, Member, Member, Member]
  // One member sends garbage for 90 s.
  await h1.page.evaluate(() => { (window as unknown as { __garbage: boolean }).__garbage = true })
  for (const member of good) await expect(tileOf(member.page, h1.id).getByTestId('tile-unreadable')).toBeVisible({ timeout: 60_000 })
  await watchOthers(good, [h1], 90)
  // Two of five.
  await h2.page.evaluate(() => { (window as unknown as { __garbage: boolean }).__garbage = true })
  for (const member of good) await expect(tileOf(member.page, h2.id).getByTestId('tile-unreadable')).toBeVisible({ timeout: 60_000 })
  await watchOthers(good, [h1, h2], 90)
})
