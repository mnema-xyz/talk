import type { Browser, BrowserContext, Page } from '@playwright/test'
import { apiFetch, expectCallConnected, leaveAndClose, observeFor, responseString } from './helpers'
import { test, expect } from './fixtures'
import { linesHeard, openPeople, traceGroup, waitUntilHeard, type Person, type TraceLine } from './reload-helpers'
import { restartServer } from './server-restart'

// A guest in a Talk with two members, on the real server. "Heard" is energy of every single line (linesHeard), in
// both directions.
//   E2E_ONLY="--project=chromium guest-call.spec.ts" e2e/run.sh

test.describe.configure({ mode: 'serial' })

const LIMIT_S = 45
const PHONE = { width: 390, height: 844 }

let people: Person[] = []
let talk = ''
let talkId = ''
let textId = ''
const guests: BrowserContext[] = []
const start = Date.now()

const owner = () => people[0]!
const joinTalk = (page: Page) => page.locator('[data-channel-type="voice"]', { hasText: talk }).click()

async function makeLink(body: Record<string, unknown> = {}): Promise<{ id: string, code: string }> {
  const made = await apiFetch(owner().page, 'POST', '/api/guest-links', { channel_id: talkId, hours: 1, ...body })
  expect(made.status, JSON.stringify(made.json)).toBe(201)
  return { id: responseString(made, 'id'), code: responseString(made, 'code') }
}

interface Guest extends Person { page: Page }

/** Counts what the page asks the browser for, and keeps the connections of a page that would not let go (`stubborn`). */
const watchPage = (stubborn: boolean) => {
  try { localStorage.setItem('mnema_dtx', 'false') } catch { /* no storage in this frame */ }
  window.__micAsked = 0
  const media = navigator.mediaDevices
  if (media) {
    const ask = media.getUserMedia.bind(media)
    media.getUserMedia = (constraints) => { window.__micAsked++; return ask(constraints) }
  }
  if (stubborn) RTCPeerConnection.prototype.close = () => undefined
}

async function openGuest(browser: Browser, code: string, name: string, stubborn = false): Promise<Guest> {
  const context = await browser.newContext({ permissions: ['microphone'], viewport: PHONE })
  guests.push(context)
  await context.addInitScript(watchPage, stubborn)
  const page = await context.newPage()
  const trace: TraceLine[] = []
  traceGroup(page, name, trace, () => start)
  await page.goto(`/j/${code}`)
  await page.getByTestId('guest-name-input').fill(name)
  await page.getByTestId('guest-accept-checkbox').check()
  await page.locator('form button[type="submit"]').click()
  return { name, page, context, id: '', trace }
}

async function hopIn(browser: Browser, code: string, name: string, stubborn = false): Promise<Guest> {
  const guest = await openGuest(browser, code, name, stubborn)
  await guest.page.getByTestId('guest-mic-allow').click()
  await expect(guest.page.getByTestId('guest-talk-count')).toBeVisible({ timeout: 20_000 })
  guest.id = responseString(await apiFetch(guest.page, 'GET', '/api/guest/me'), 'id')
  return guest
}

async function allHear(what: string, who: Person[], limit = LIMIT_S) {
  const { seconds, heard } = await waitUntilHeard(who, who.length - 1, limit, Date.now())
  console.log(`[guest call] ${test.info().project.name} ${what}: ${seconds} s ${JSON.stringify(heard)}`)
  expect(seconds, `${what}: lines heard ${JSON.stringify(heard)}`).not.toBeNull()
}

const bytesIn = (page: Page) => page.evaluate(async () => {
  let bytes = 0
  for (const pc of window.__pcs) (await pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp') bytes += s.bytesReceived || 0 })
  return bytes
})
const bytesOut = (page: Page) => page.evaluate(async () => {
  let bytes = 0
  for (const pc of window.__pcs) (await pc.getStats()).forEach((s) => { if (s.type === 'outbound-rtp') bytes += s.bytesSent || 0 })
  return bytes
})

async function seatMembers(browser: Browser) {
  await leaveAndClose(people.map(p => p.context))
  people = await openPeople(browser, 2, () => start)
  if (!talkId) {
    talk = `Hop ${Date.now().toString(36)}`
    const { page } = owner()
    expect((await apiFetch(page, 'PUT', '/api/admin/guests/settings', { enabled: true, who: 'create_invites' })).status).toBeLessThan(300)
    const voice = await apiFetch(page, 'POST', '/api/admin/channels', { name: talk, type: 'voice' })
    talkId = responseString(voice, 'id')
    textId = responseString(await apiFetch(page, 'POST', '/api/admin/channels', { name: `text-${Date.now().toString(36)}`, type: 'text' }), 'id')
  }
  for (const p of people) {
    await p.page.reload()
    await joinTalk(p.page)
    await expectCallConnected(p.page, 20_000)
  }
  await allHear('two members', people)
}
// Also who became a member meanwhile: a closed window keeps their seat for 30 s, and the next spec counts the seats.
test.afterEach(() => leaveAndClose(guests))
test.afterAll(() => leaveAndClose(people.map(p => p.context)))

test.describe('call and listener', () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000)
    await seatMembers(browser)
  })

test('a guest and two members hear each other, also after everybody reloads and the server restarts', async ({ browser }) => {
  test.setTimeout(420_000)
  const guest = await hopIn(browser, (await makeLink()).code, 'Max')
  const all = [...people, guest]
  await allHear('hopped in', all)

  await guest.page.reload()
  await allHear('guest reloaded', all)
  await expect(guest.page.getByTestId('guest-mic-prompt')).toHaveCount(0)

  await people[1]!.page.reload()
  await allHear('member reloaded', all)

  restartServer(2)
  await observeFor(guest.page, 3000)
  await allHear('server restarted', all)
  await guest.page.getByTestId('guest-leave-button-mobile').click()
  await expect(guest.page.getByTestId('guest-end-screen')).toHaveAttribute('data-end-kind', 'left')
  await expect.poll(() => linesHeard(owner().page), { timeout: 30_000 }).toBe(1)
})

test('who only listens sends nothing and is not asked for a microphone, until they tap it', async ({ browser }) => {
  test.setTimeout(180_000)
  const guest = await openGuest(browser, (await makeLink()).code, 'Lea')
  await guest.page.getByTestId('guest-mic-listen').click()
  await expect.poll(() => linesHeard(guest.page), { timeout: 45_000 }).toBe(2)
  expect(await guest.page.evaluate(() => window.__micAsked)).toBe(0)
  expect(await bytesOut(guest.page)).toBe(0)
  expect(await linesHeard(owner().page)).toBe(1)

  await guest.page.getByTestId('guest-mute-button-mobile').click()
  await allHear('listener speaks', [...people, guest])

  // Muted: a reload brings them back without a microphone.
  await guest.page.getByTestId('guest-mute-button-mobile').click()
  await expect.poll(() => linesHeard(owner().page), { timeout: 20_000 }).toBe(1)
  await guest.page.reload()
  await expect.poll(() => linesHeard(guest.page), { timeout: 45_000 }).toBe(2)
  expect(await guest.page.evaluate(() => window.__micAsked)).toBe(0)
})
})

test.describe('removal', () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000)
    await seatMembers(browser)
  })

for (const way of ['is sent away', 'has the link closed', 'is sent away with all guests'] as const) {
  test(`a guest who ${way} gets nothing more, even from a page that does not let go, and the others go on with new keys`, async ({ browser }) => {
    test.setTimeout(180_000)
    const link = await makeLink()
    const guest = await hopIn(browser, link.code, 'Tom', true)
    await allHear(`before: ${way}`, [...people, guest])
    const at = Date.now() - start
    const { page } = owner()
    const done = way === 'is sent away' ? await apiFetch(page, 'DELETE', `/api/guests/${guest.id}`)
      : way === 'has the link closed' ? await apiFetch(page, 'DELETE', `/api/guest-links/${link.id}`)
        : await apiFetch(page, 'PUT', '/api/admin/raid/guests', { active: true, remove_guests: true, hours: 1 })
    expect(done.status, JSON.stringify(done.json)).toBeLessThan(300)
    await expect(guest.page.getByTestId('guest-end-screen')).toHaveAttribute('data-end-kind', way === 'is sent away' ? 'removed' : 'link_closed')

    await observeFor(guest.page, 2000)
    const before = await bytesIn(guest.page)
    await observeFor(guest.page, 4000)
    expect(await bytesIn(guest.page), 'the server went on sending to a guest who is gone').toBe(before)
    await allHear(`after: ${way}`, people)
    const commits = owner().trace.filter(line => line.at > at && line.kind === 'media_commit')
    expect(commits.length, 'the members took no new keys').toBeGreaterThan(0)
    expect(guest.trace.filter(line => line.at > at && line.dir === 'recv' && line.kind === 'media_commit')).toEqual([])
    if (way === 'is sent away with all guests') expect((await apiFetch(page, 'PUT', '/api/admin/raid/guests', { active: false })).status).toBeLessThan(300)
  })
}
})

test.describe('chat and membership', () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000)
    await seatMembers(browser)
  })

test('a guest of a chat link gets no Talk, whatever their page sends', async ({ browser }) => {
  const guest = await openGuest(browser, (await makeLink({ channel_id: textId })).code, 'Kim')
  await expect(guest.page.getByTestId('guest-chat-view')).toBeVisible()
  expect((await apiFetch(guest.page, 'GET', '/api/guest/webrtc/config')).status).toBeGreaterThanOrEqual(400)
  const answers = await guest.page.evaluate(channel => new Promise<string[]>((resolve) => {
    const seen: string[] = []
    const socket = new WebSocket(`ws://${location.host}/api/guest/ws`)
    socket.onmessage = ({ data }) => { seen.push((JSON.parse(String(data)) as { type: string }).type) }
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: 'voice_join', payload: { channel_id: channel, tab: 'x', media: 2, group: { state: null, package: 'AAAA' } } }))
      setTimeout(() => { socket.close(); resolve(seen) }, 3000)
    }
  }), talkId)
  expect(answers.filter(type => /^(voice|webrtc|media)_/.test(type))).toEqual([])
  expect(await linesHeard(owner().page)).toBe(1)
})

test('a tab that was not on a visit asks before it goes on with it, a reload does not', async ({ browser }) => {
  const name = 'W'.repeat(24)
  const { code } = await makeLink({ channel_id: textId })
  const guest = await openGuest(browser, code, name)
  await expect(guest.page.getByTestId('guest-chat-view')).toBeVisible()
  await guest.page.reload()
  await expect(guest.page.getByTestId('guest-chat-view')).toBeVisible()

  // The same browser, another tab, on the narrowest phone and in both languages.
  let other: Page = guest.page
  for (const language of ['de-DE', 'en-US']) {
    other = await guest.context.newPage()
    await other.addInitScript(value => Object.defineProperty(navigator, 'language', { get: () => value }), language)
    await other.setViewportSize({ width: 320, height: 640 })
    await other.goto(`/j/${code}`)
    await expect(other.getByTestId('guest-resume-continue')).toContainText(name)
    await expect(other.getByTestId('guest-chat-view')).toHaveCount(0)
    expect(await other.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="guest-door"] button')]
      .filter(button => button.getBoundingClientRect().right > window.innerWidth || button.scrollWidth > button.clientWidth).map(button => button.textContent))).toEqual([])
  }

  await other.getByTestId('guest-resume-new').focus()
  await other.keyboard.press('Enter')
  await expect(other.getByTestId('guest-name-input')).toHaveValue('')
  await expect(guest.page.getByTestId('guest-end-screen')).toBeVisible()
  expect((await apiFetch(other, 'GET', '/api/guest/me')).status).toBe(401)
})

/** The questions of guests as the member's page gets them. */
function questionsTo(page: Page): string[] {
  const ids: string[] = []
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    const text = String(payload)
    if (text.includes('"guest_request"')) ids.push((JSON.parse(text) as { payload: { id: string } }).payload.id)
  }))
  return ids
}

test('a guest who asks is let in, asks to become a member, signs up and goes on in the Talk', async ({ browser }) => {
  test.setTimeout(300_000)
  const questions = questionsTo(owner().page)
  await owner().page.reload()
  await allHear('owner reloaded', people)
  const guest = await openGuest(browser, (await makeLink({ ask: true })).code, 'Nora')
  await expect(guest.page.getByTestId('guest-wait')).toBeVisible()
  await expect.poll(() => questions.length, { timeout: 30_000 }).toBeGreaterThan(0)
  expect((await apiFetch(owner().page, 'POST', `/api/guest-requests/${questions[0]}`, { allow: true })).status).toBe(204)
  await guest.page.getByTestId('guest-mic-allow').click()
  await allHear('let in', [...people, guest])

  await guest.page.getByTestId('guest-ask-member').filter({ visible: true }).click()
  await expect(guest.page.getByTestId('guest-asked').filter({ visible: true })).toBeVisible()
  guest.id = responseString(await apiFetch(guest.page, 'GET', '/api/guest/me'), 'id')
  expect((await apiFetch(owner().page, 'PUT', `/api/guests/${guest.id}/membership`)).status).toBe(204)
  await guest.page.getByTestId('guest-become-member').filter({ visible: true }).click({ timeout: 25_000 })
  await expect(guest.page.getByTestId('guest-signup-username')).toHaveValue('nora')
  // They stay in the Talk while they choose a password.
  await allHear('while signing up', [...people, guest])
  await guest.page.getByTestId('guest-signup-username').fill(`nora_${start.toString(36)}`)
  await guest.page.getByTestId('guest-signup-password').fill('long-enough-for-this')
  await guest.page.getByTestId('guest-signup-submit').click()
  await expect(guest.page.getByTestId('guest-member-done')).toBeVisible()
  await guest.page.getByTestId('guest-member-back').click()
  await expect(guest.page).toHaveURL(/\/v\//)
  await allHear('back as a member', [...people, guest])
})
})
