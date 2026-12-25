import type { BrowserContext, Page, WebSocketRoute } from '@playwright/test'
import { apiFetch, expectTalkLive, leaveAndClose, observeFor, responseString } from './helpers'
import { test, expect } from './fixtures'
import { linesHeard, openPeople, waitUntilHeard, type Person } from './reload-helpers'
import { restartServer } from './server-restart'

// The media group of a Talk, whose order the server gives (doc/talk-lead.md): everybody hears everybody, also after a
// reload, a short drop and a restart of the server, and whoever is removed hears nobody any more.

test.describe.configure({ mode: 'serial' })

const opened: BrowserContext[] = []
test.afterEach(() => leaveAndClose(opened))

/** Lets a test cut the socket the page uses, and tells how often the server went on with its media connection (webrtc_kept). */
async function watchSocket(page: Page) {
  let open: { page: WebSocketRoute, server: WebSocketRoute } | null = null
  let kept = 0
  let away = false
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    if (away) return void ws.close()
    const server = ws.connectToServer()
    open = { page: ws, server }
    ws.onMessage(message => server.send(message))
    server.onMessage((message) => {
      if (String(message).startsWith('{"type":"webrtc_kept"')) kept++
      ws.send(message)
    })
  })
  return {
    kept: () => kept,
    async cut() {
      if (!open) throw new Error('the page has no socket yet')
      await Promise.all([open.server.close(), open.page.close()])
    },
    /** No socket comes up while it is away. */
    away(now: boolean) { away = now },
  }
}

/** The code that is the same for everybody who holds the same keys. */
async function safetyCode(page: Page): Promise<string | null> {
  const code = page.getByTestId('media-safety-code')
  await page.getByTestId('voice-panel-ping').click()
  await expect(code).toHaveText(/^\d{5} \d{5} \d{5} \d{5}$/)
  const text = await code.textContent()
  // Left open, it would lie over the button with which the clean-up leaves the Talk.
  await page.keyboard.press('Escape')
  await expect(code).toBeHidden()
  return text
}

/** How long, in ms, the longest pause in the sound of the others was while `during` ran. */
async function longestSilence(page: Page, during: () => Promise<unknown>): Promise<number> {
  await page.evaluate(() => {
    const watch = { last: performance.now(), longest: 0, samples: new Map<string, number>(), stop: 0 }
    Object.assign(window, { __silence: watch })
    watch.stop = window.setInterval(async () => {
      let grew = 0, lines = 0
      for (const pc of window.__pcs) {
        if (pc.connectionState === 'closed') continue
        for (const s of (await pc.getStats()).values()) {
          if (s.type !== 'inbound-rtp' || s.kind !== 'audio') continue
          lines++
          const energy = s.totalAudioEnergy || 0
          if (energy > (watch.samples.get(s.id) ?? Infinity)) grew++
          watch.samples.set(s.id, energy)
        }
      }
      const now = performance.now()
      watch.longest = Math.max(watch.longest, now - watch.last)
      if (lines > 0 && grew === lines) watch.last = now
    }, 100)
  })
  await during()
  return page.evaluate(() => {
    const watch = (window as unknown as { __silence: { longest: number, stop: number } }).__silence
    clearInterval(watch.stop)
    return Math.round(watch.longest)
  })
}

async function together(people: Person[]) {
  for (const p of people) await expect.poll(() => linesHeard(p.page), { timeout: 45_000, intervals: [100] }).toBe(people.length - 1)
  // A change of the group may be on its way to one of them.
  await expect.poll(async () => new Set(await Promise.all(people.map(p => safetyCode(p.page)))).size).toBe(1)
}

test('everybody hears everybody after a reload, a drop, a restart of the server, and nobody who was removed does', async ({ browser }) => {
  test.setTimeout(400_000)
  const people = await openPeople(browser, 3, () => 0)
  opened.push(...people.map(p => p.context))
  const [owner, ben, cleo] = people as [Person, Person, Person]
  const name = `Group ${Date.now().toString(36)}`
  const talk = await apiFetch(owner.page, 'POST', '/api/admin/channels', { name, type: 'voice' })
  expect(talk.status).toBe(201)
  const sockets = new Map<Person, Awaited<ReturnType<typeof watchSocket>>>()
  for (const p of people) {
    sockets.set(p, await watchSocket(p.page))
    await p.page.reload()
    await p.page.locator('[data-channel-type="voice"]', { hasText: name }).click()
    await expectTalkLive(p.page)
  }
  await together(people)
  const note = (what: string, value: unknown) => { console.log(`${test.info().project.name} ${what}: ${JSON.stringify(value)}`) }

  await test.step('one reloads', async () => {
    const at = Date.now()
    await ben.page.reload()
    const healed = await waitUntilHeard(people, 2, 30, at)
    note('reload, everybody hears both others after s', healed)
    expect(healed.seconds).not.toBeNull()
    await together(people)
  })

  await test.step('the socket of one drops for a moment, and nobody hears it', async () => {
    const connections = await cleo.page.evaluate(() => window.__pcs.length)
    const silent = await Promise.all(people.map(p => longestSilence(p.page, async () => {
      if (p === cleo) await sockets.get(cleo)?.cut()
      await observeFor(p.page, 8000)
    })))
    note('drop, longest pause in ms (owner, ben, cleo)', silent)
    expect(sockets.get(cleo)?.kept()).toBe(1)
    expect(await cleo.page.evaluate(() => window.__pcs.length)).toBe(connections)
    expect(Math.max(...silent)).toBeLessThan(1500)
    await together(people)
  })

  await test.step('the server restarts', async () => {
    const at = Date.now()
    restartServer(2)
    // Until the server is gone they still hear each other.
    await expect.poll(() => apiFetch(owner.page, 'GET', '/api/health').then(r => r.status, () => 0), { intervals: [50] }).not.toBe(200)
    const healed = await waitUntilHeard(people, 2, 60, at)
    note('restart, everybody hears both others after s', healed)
    expect(healed.seconds).not.toBeNull()
    await together(people)
  })

  await test.step('one is removed', async () => {
    const removed = await apiFetch(owner.page, 'POST', `/api/channels/${responseString(talk, 'id')}/voice/${ben.id}/disconnect`)
    expect(removed.status).toBeLessThan(300)
    await expect(ben.page.getByRole('button', { name: 'Verlassen' })).toHaveCount(0)
    expect(await linesHeard(ben.page)).toBe(0)
    await together([owner, cleo])
  })
})

test('a camera switched on and off while the socket was away is on and off for the others', async ({ browser }) => {
  test.setTimeout(150_000)
  const people = await openPeople(browser, 2, () => 0)
  opened.push(...people.map(p => p.context))
  const [owner, ben] = people as [Person, Person]
  const name = `Camera ${Date.now().toString(36)}`
  expect((await apiFetch(owner.page, 'POST', '/api/admin/channels', { name, type: 'voice' })).status).toBe(201)
  const socket = await watchSocket(ben.page)
  for (const p of people) {
    await p.page.reload()
    await p.page.locator('[data-channel-type="voice"]', { hasText: name }).click()
    await expectTalkLive(p.page)
  }
  await together(people)
  const picture = owner.page.locator(`[data-participant-tile][data-user-id="${ben.id}"] video`)
  const whileAway = async (does: () => Promise<unknown>) => {
    const kept = socket.kept()
    socket.away(true)
    await socket.cut()
    await does()
    socket.away(false)
    // The picture can be there before the socket is: the media connection stands all the time.
    await expect.poll(() => socket.kept(), { timeout: 30_000 }).toBe(kept + 1)
  }
  await expect(picture).toHaveCount(0)
  await whileAway(() => ben.page.getByRole('button', { name: 'Kamera einschalten' }).first().click())
  await expect.poll(() => picture.evaluateAll(videos => videos.some(video => (video as HTMLVideoElement).videoWidth > 0)), { timeout: 30_000 }).toBe(true)
  await whileAway(() => ben.page.getByRole('button', { name: 'Kamera ausschalten' }).first().click())
  await expect(picture).toHaveCount(0, { timeout: 30_000 })
  expect(await ben.page.evaluate(() => window.__pcs.filter(pc => pc.connectionState === 'connected').length)).toBe(1)
})
