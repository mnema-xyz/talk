import type { BrowserContext, Page } from '@playwright/test'
import { apiFetch, audioDecodedIn, expectTalkLive, leaveAndClose, responseString, suiteMember } from './helpers'
import { test, expect } from './fixtures'

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')
const VOICE_CHANNEL = `Patient ${Date.now().toString(36)}`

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

async function join(page: Page) {
  await page.reload()
  await page.locator('[data-channel-type="voice"]', { hasText: VOICE_CHANNEL }).click()
  await expectTalkLive(page)
}

/** Energy of the sound this page receives: a line that carries silence, or nothing, adds none. */
const energyIn = (page: Page) => page.evaluate(async () => {
  let energy = 0
  ;(await window.__pcs.at(-1)?.getStats())?.forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'audio') energy += s.totalAudioEnergy || 0 })
  return energy
})

// The browser's question about the microphone may stay open for as long as the member does not look: the member is in
// the Talk meanwhile, and the microphone goes onto the running connection once the browser hands it over.
test('a microphone the browser hands over late is heard in the running Talk', async ({ browser }) => {
  test.setTimeout(120_000)
  const contexts = await Promise.all([0, 1].map(() => browser.newContext({ permissions: ['microphone', 'camera'] })))
  opened.push(...contexts)
  const [ownerCtx, memberCtx] = contexts as [BrowserContext, BrowserContext]
  await ownerCtx.addInitScript(() => localStorage.setItem('mnema_dtx', 'false'))
  await memberCtx.addInitScript(() => {
    localStorage.setItem('mnema_dtx', 'false')
    const devices = navigator.mediaDevices
    const capture = devices.getUserMedia.bind(devices)
    const answered = new Promise<void>(resolve => addEventListener('test-answer-microphone', () => resolve(), { once: true }))
    devices.getUserMedia = async constraints => { await answered; return capture(constraints) }
  })
  const [owner, member] = await Promise.all(contexts.map(context => context.newPage())) as [Page, Page]
  await signIn(owner, ADMIN_USER, ADMIN_PASSWORD)
  expect((await apiFetch(owner, 'POST', '/api/admin/channels', { name: VOICE_CHANNEL, type: 'voice' })).status).toBe(201)
  if (suiteMember.registered) {
    await signIn(member, suiteMember.username, suiteMember.password)
  } else {
    const invite = await apiFetch(owner, 'POST', '/api/admin/invites', { max_uses: 1 })
    await member.goto('/')
    expect((await apiFetch(member, 'POST', '/api/auth/register', { username: suiteMember.username, password: suiteMember.password, invite_code: responseString(invite, 'code') })).status).toBe(201)
    suiteMember.registered = true
  }
  await join(owner)
  await join(member)

  // In the Talk without a microphone: the member hears the Owner, and the page says what it waits for.
  const before = await audioDecodedIn(member)
  await expect.poll(() => audioDecodedIn(member), { timeout: 15_000 }).toBeGreaterThan(before)
  const waiting = member.getByText('Warten auf dein Mikrofon')
  await expect(waiting).toBeVisible()
  expect(await energyIn(owner)).toBe(0)

  await member.evaluate(() => dispatchEvent(new Event('test-answer-microphone')))
  await expect.poll(() => energyIn(owner), { timeout: 15_000 }).toBeGreaterThan(0)
  await expect(waiting).toBeHidden()
})
