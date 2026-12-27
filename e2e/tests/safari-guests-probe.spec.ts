import type { Browser, BrowserContext, Page } from '@playwright/test'
import { apiFetch, expectCallConnected, leaveAndClose, observeFor, responseString } from './helpers'
import { test } from './fixtures'
import { openPeople, type Person } from './reload-helpers'
import { restartServer } from './server-restart'

// Diagnosis-only Probe 2 for macOS WebKit degradation in guest-call.spec.ts.
// Probe 1 refuted ordinary-member join/leave churn and 3 WebKit processes alone.
// Each leg here adds ONE difference from guest-call.spec.ts:
//   Leg C (leg-c-guest):    2 members + rotating guest by link (PHONE viewport, clean leave), 6 cycles in 1 test
//   Leg D (leg-d-restart):  as C, preceded by Test 1 reloads + restartServer(2)
//   Leg E (leg-e-stubborn): as C, guest removed via DELETE /api/guests/{id} with stubborn=true + 6 s observe
//   Leg F (leg-f-serial):   as C, 2 members in test.beforeAll across 6 serial test() blocks (multi-chunk tracing)
// Always exits green; reports [safari-probe] JSON lines for $GITHUB_STEP_SUMMARY.
//   E2E_ONLY="--project=webkit --grep=leg-c-guest|leg-f-serial safari-guests-probe.spec.ts" e2e/run.sh

test.describe.configure({ mode: 'serial' })

const PHONE = { width: 390, height: 844 }

interface ProbeSample {
  name: string
  evalMs: number
  timedOut?: boolean
  error?: string
  statsMs?: number
  maxLoopLagMs?: number
  setRemoteMaxMs?: number
  setRemoteCount?: number
  createAnswerMaxMs?: number
  setLocalMaxMs?: number
  getStatsMaxMs?: number
  getStatsCount?: number
  offersSeen?: number
  dupOffers?: number
  answersSent?: number
  signaling?: string
  pcs?: number
  openPcs?: number
  transceivers?: number
  senders?: number
  m3Dir?: string | null
  audioTags?: number
  unreadable?: number
  packetsSent2s?: number
  linesHeard?: number
}

interface GuestHandle {
  context: BrowserContext
  page: Page
  id: string
}

const probeInit = () => {
  const g = window as unknown as Record<string, unknown>
  const stats = {
    maxLoopLagMs: 0,
    setRemoteMaxMs: 0,
    setRemoteCount: 0,
    createAnswerMaxMs: 0,
    setLocalMaxMs: 0,
    getStatsMaxMs: 0,
    getStatsCount: 0,
    offersSeen: 0,
    dupOffers: 0,
    answersSent: 0,
    lastOfferOrigin: '',
  }
  g['__safariProbe'] = stats

  let lastTick = performance.now()
  setInterval(() => {
    const now = performance.now()
    const lag = Math.max(0, Math.round(now - lastTick - 250))
    if (lag > stats.maxLoopLagMs) stats.maxLoopLagMs = lag
    lastTick = now
  }, 250)

  const proto = RTCPeerConnection.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
  const wrap = (key: string, onStart: (arg0: unknown) => void, onDone: (dt: number) => void) => {
    const orig = proto[key]
    if (typeof orig !== 'function') return
    proto[key] = function (this: RTCPeerConnection, ...args: unknown[]) {
      const t0 = performance.now()
      onStart(args[0])
      return orig.apply(this, args).finally(() => onDone(Math.round(performance.now() - t0)))
    }
  }
  wrap('setRemoteDescription', (arg0) => {
    const desc = arg0 as RTCSessionDescriptionInit | undefined
    if (desc?.type === 'offer') {
      stats.offersSeen++
      const origin = String(desc.sdp ?? '').split(/\r?\n/).find(l => l.startsWith('o=')) ?? ''
      if (origin && origin === stats.lastOfferOrigin) stats.dupOffers++
      stats.lastOfferOrigin = origin
    }
  }, (dt) => {
    stats.setRemoteCount++
    if (dt > stats.setRemoteMaxMs) stats.setRemoteMaxMs = dt
  })
  wrap('createAnswer', () => undefined, (dt) => {
    if (dt > stats.createAnswerMaxMs) stats.createAnswerMaxMs = dt
  })
  wrap('setLocalDescription', (arg0) => {
    const desc = arg0 as RTCLocalSessionDescriptionInit | undefined
    if (desc?.type === 'answer') stats.answersSent++
  }, (dt) => {
    if (dt > stats.setLocalMaxMs) stats.setLocalMaxMs = dt
  })
  wrap('getStats', () => undefined, (dt) => {
    stats.getStatsCount++
    if (dt > stats.getStatsMaxMs) stats.getStatsMaxMs = dt
  })
}

async function samplePage(name: string, page: Page, timeoutMs = 15_000): Promise<ProbeSample> {
  const t0 = Date.now()
  const work = page.evaluate(async () => {
    const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
    const open = window.__pcs.filter(p => p.connectionState !== 'closed')
    const pc = open.at(-1) ?? window.__pcs.at(-1)
    const g = (window as unknown as { __safariProbe?: Record<string, number> }).__safariProbe ?? {}
    const readAudio = async () => {
      const lines: Record<string, { e: number, s: number }> = {}
      let outPkts = 0
      const st0 = performance.now()
      if (pc) {
        ;(await pc.getStats()).forEach((s) => {
          if (s.type === 'inbound-rtp' && s.kind === 'audio') lines[`${s.id}/${s.ssrc}`] = { e: s.totalAudioEnergy || 0, s: s.totalSamplesReceived || 0 }
          if (s.type === 'outbound-rtp' && s.kind === 'audio') outPkts += s.packetsSent || 0
        })
      }
      return { lines, outPkts, statsMs: Math.round(performance.now() - st0) }
    }
    const before = await readAudio()
    await wait(2000)
    const after = await readAudio()
    const heard = Object.entries(after.lines).filter(([k, now]) => {
      const was = before.lines[k]
      return was !== undefined && now.s > was.s && now.e - was.e > 0.002
    }).length
    const trs = pc?.getTransceivers() ?? []
    const snap = {
      statsMs: Math.max(before.statsMs, after.statsMs),
      maxLoopLagMs: g['maxLoopLagMs'] ?? 0,
      setRemoteMaxMs: g['setRemoteMaxMs'] ?? 0,
      setRemoteCount: g['setRemoteCount'] ?? 0,
      createAnswerMaxMs: g['createAnswerMaxMs'] ?? 0,
      setLocalMaxMs: g['setLocalMaxMs'] ?? 0,
      getStatsMaxMs: g['getStatsMaxMs'] ?? 0,
      getStatsCount: g['getStatsCount'] ?? 0,
      offersSeen: g['offersSeen'] ?? 0,
      dupOffers: g['dupOffers'] ?? 0,
      answersSent: g['answersSent'] ?? 0,
      signaling: pc?.signalingState ?? 'none',
      pcs: window.__pcs.length,
      openPcs: open.length,
      transceivers: trs.length,
      senders: pc?.getSenders().length ?? 0,
      m3Dir: trs[3]?.currentDirection ?? null,
      audioTags: document.querySelectorAll('#mnema-audio-sink audio').length,
      unreadable: document.querySelectorAll('[data-testid="tile-unreadable"]').length,
      packetsSent2s: after.outPkts - before.outPkts,
      linesHeard: heard,
    }
    g['maxLoopLagMs'] = 0
    g['setRemoteMaxMs'] = 0
    g['createAnswerMaxMs'] = 0
    g['setLocalMaxMs'] = 0
    g['getStatsMaxMs'] = 0
    return snap
  })
  const timer = new Promise<'timeout'>(r => setTimeout(() => r('timeout'), timeoutMs))
  try {
    const res = await Promise.race([work, timer])
    if (res === 'timeout') return { name, evalMs: Date.now() - t0, timedOut: true }
    return { name, evalMs: Date.now() - t0, ...res }
  } catch (err) {
    return { name, evalMs: Date.now() - t0, error: String(err).slice(0, 120) }
  }
}

const joinTalk = (page: Page, name: string) => page.locator('[data-channel-type="voice"]', { hasText: name }).click()

async function setupStayers(browser: Browser, leg: string): Promise<{ stayers: Person[], talkId: string }> {
  const t0 = Date.now()
  const stayers = await openPeople(browser, 2, () => t0)
  for (const p of stayers) {
    await p.context.addInitScript(probeInit)
    await p.page.reload()
  }
  const owner = stayers[0]!
  await apiFetch(owner.page, 'PUT', '/api/admin/guests/settings', { enabled: true, who: 'create_invites' })
  const talk = `Probe-${leg}-${Date.now().toString(36)}`
  const voice = await apiFetch(owner.page, 'POST', '/api/admin/channels', { name: talk, type: 'voice' })
  const talkId = responseString(voice, 'id')
  for (const p of stayers) {
    await p.page.reload()
    await joinTalk(p.page, talk)
    await expectCallConnected(p.page, 20_000).catch(() => undefined)
  }
  return { stayers, talkId }
}

async function makeLink(owner: Page, talkId: string): Promise<{ id: string, code: string }> {
  const made = await apiFetch(owner, 'POST', '/api/guest-links', { channel_id: talkId, hours: 1 })
  return { id: responseString(made, 'id'), code: responseString(made, 'code') }
}

async function hopInGuest(browser: Browser, code: string, name: string, stubborn = false): Promise<GuestHandle> {
  const context = await browser.newContext({ permissions: ['microphone'], viewport: PHONE })
  await context.addInitScript((isStubborn: boolean) => {
    try { localStorage.setItem('mnema_dtx', 'false') } catch { /* ignore */ }
    if (isStubborn) RTCPeerConnection.prototype.close = () => undefined
  }, stubborn)
  await context.addInitScript(probeInit)
  const page = await context.newPage()
  await page.goto(`/j/${code}`)
  await page.getByTestId('guest-name-input').fill(name)
  await page.getByTestId('guest-accept-checkbox').check()
  await page.locator('form button[type="submit"]').click()
  await page.getByTestId('guest-mic-allow').click()
  await page.getByTestId('guest-talk-count').waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined)
  const me = await apiFetch(page, 'GET', '/api/guest/me').catch(() => null)
  const id = me && me.status === 200 ? responseString(me, 'id') : ''
  return { context, page, id }
}

async function leaveGuestClean(guest: GuestHandle) {
  await guest.page.getByTestId('guest-leave-button-mobile').click({ timeout: 5_000 }).catch(() => undefined)
  await leaveAndClose([guest.context])
}

async function bytesInSafe(page: Page, timeoutMs = 8_000): Promise<number> {
  const work = page.evaluate(async () => {
    let bytes = 0
    for (const pc of window.__pcs) (await pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp') bytes += s.bytesReceived || 0 })
    return bytes
  }).catch(() => -1)
  const timer = new Promise<number>(r => setTimeout(() => r(-1), timeoutMs))
  return Promise.race([work, timer])
}

async function sampleAll(leg: string, cycle: number, phase: string, stayers: Person[], guest?: GuestHandle, extra: Record<string, unknown> = {}): Promise<boolean> {
  const targets = guest
    ? [...stayers.map(p => samplePage(p.name, p.page)), samplePage('guest', guest.page)]
    : stayers.map(p => samplePage(p.name, p.page))
  const samples = await Promise.all(targets)
  console.log(`[safari-probe] ${JSON.stringify({ leg, cycle, phase, ...extra, samples })}`)
  return samples.some(s => s.timedOut)
}

test('probe leg-c-guest: 2 members + rotating guest by link x 6 cycles (no stubborn)', async ({ browser }) => {
  test.setTimeout(240_000)
  const { stayers, talkId } = await setupStayers(browser, 'leg-c-guest')
  try {
    for (let cycle = 1; cycle <= 6; cycle++) {
      let guest: GuestHandle | null = null
      try {
        const link = await makeLink(stayers[0]!.page, talkId)
        guest = await hopInGuest(browser, link.code, `Guest${cycle}`, false)
        await observeFor(guest.page, 2500)
        if (await sampleAll('leg-c-guest', cycle, 'cycle', stayers, guest)) break
      } catch (err) {
        console.log(`[safari-probe] ${JSON.stringify({ leg: 'leg-c-guest', cycle, error: String(err).slice(0, 160) })}`)
        break
      } finally {
        if (guest) await leaveGuestClean(guest)
      }
    }
  } finally {
    await leaveAndClose(stayers.map(p => p.context))
  }
})

test('probe leg-d-restart: as C after Test 1 reloads and restartServer(2)', async ({ browser }) => {
  test.setTimeout(360_000)
  const { stayers, talkId } = await setupStayers(browser, 'leg-d-restart')
  try {
    let stalled = false
    for (let cycle = 1; cycle <= 6 && !stalled; cycle++) {
      let guest: GuestHandle | null = null
      try {
        const link = await makeLink(stayers[0]!.page, talkId)
        guest = await hopInGuest(browser, link.code, cycle === 1 ? 'Max' : `Guest${cycle}`, false)
        await observeFor(guest.page, 2500)
        if (cycle === 1) {
          stalled = await sampleAll('leg-d-restart', cycle, 'hopped-in', stayers, guest)
          if (stalled) break
          await guest.page.reload()
          await guest.page.getByTestId('guest-talk-count').waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined)
          await observeFor(guest.page, 2500)
          stalled = await sampleAll('leg-d-restart', cycle, 'guest-reloaded', stayers, guest)
          if (stalled) break
          await stayers[1]!.page.reload()
          await expectCallConnected(stayers[1]!.page, 20_000).catch(() => undefined)
          await observeFor(guest.page, 2500)
          stalled = await sampleAll('leg-d-restart', cycle, 'member-reloaded', stayers, guest)
          if (stalled) break
          restartServer(2)
          await observeFor(guest.page, 3000)
          for (const p of stayers) await expectCallConnected(p.page, 25_000).catch(() => undefined)
          await guest.page.getByTestId('guest-talk-count').waitFor({ state: 'visible', timeout: 25_000 }).catch(() => undefined)
          await observeFor(guest.page, 2500)
          stalled = await sampleAll('leg-d-restart', cycle, 'server-restarted', stayers, guest)
        } else {
          stalled = await sampleAll('leg-d-restart', cycle, 'cycle', stayers, guest)
        }
      } catch (err) {
        console.log(`[safari-probe] ${JSON.stringify({ leg: 'leg-d-restart', cycle, error: String(err).slice(0, 160) })}`)
        break
      } finally {
        if (guest) await leaveGuestClean(guest)
      }
    }
  } finally {
    await leaveAndClose(stayers.map(p => p.context))
  }
})

test('probe leg-e-stubborn: as C, guest removed via DELETE /api/guests with stubborn=true', async ({ browser }) => {
  test.setTimeout(360_000)
  const { stayers, talkId } = await setupStayers(browser, 'leg-e-stubborn')
  try {
    for (let cycle = 1; cycle <= 6; cycle++) {
      let guest: GuestHandle | null = null
      try {
        const link = await makeLink(stayers[0]!.page, talkId)
        guest = await hopInGuest(browser, link.code, `Tom${cycle}`, true)
        await observeFor(guest.page, 2500)
        if (await sampleAll('leg-e-stubborn', cycle, 'before', stayers, guest)) break
        if (guest.id) await apiFetch(stayers[0]!.page, 'DELETE', `/api/guests/${guest.id}`).catch(() => undefined)
        await guest.page.getByTestId('guest-end-screen').waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined)
        await observeFor(guest.page, 2000)
        const before = await bytesInSafe(guest.page)
        await observeFor(guest.page, 4000)
        const after = await bytesInSafe(guest.page)
        if (await sampleAll('leg-e-stubborn', cycle, 'after', stayers, undefined, { bytesInDelta: before >= 0 && after >= 0 ? after - before : -1 })) break
      } catch (err) {
        console.log(`[safari-probe] ${JSON.stringify({ leg: 'leg-e-stubborn', cycle, error: String(err).slice(0, 160) })}`)
        break
      } finally {
        if (guest) await leaveAndClose([guest.context])
      }
    }
  } finally {
    await leaveAndClose(stayers.map(p => p.context))
  }
})

test.describe('probe leg-f-serial: 2 members in beforeAll across 6 serial tests', () => {
  let serialStayers: Person[] = []
  let serialTalkId = ''
  let serialTimedOut = false
  const serialGuests: BrowserContext[] = []

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000)
    const setup = await setupStayers(browser, 'leg-f-serial')
    serialStayers = setup.stayers
    serialTalkId = setup.talkId
  })

  test.afterEach(() => leaveAndClose(serialGuests))
  test.afterAll(() => leaveAndClose(serialStayers.map(p => p.context)))

  for (let cycle = 1; cycle <= 6; cycle++) {
    test(`probe leg-f-serial cycle ${cycle}`, async ({ browser }) => {
      test.setTimeout(120_000)
      if (serialTimedOut || serialStayers.length < 2) return
      let guest: GuestHandle | null = null
      try {
        const link = await makeLink(serialStayers[0]!.page, serialTalkId)
        guest = await hopInGuest(browser, link.code, `Serial${cycle}`, false)
        serialGuests.push(guest.context)
        await observeFor(guest.page, 2500)
        serialTimedOut = await sampleAll('leg-f-serial', cycle, 'cycle', serialStayers, guest)
      } catch (err) {
        serialTimedOut = true
        console.log(`[safari-probe] ${JSON.stringify({ leg: 'leg-f-serial', cycle, error: String(err).slice(0, 160) })}`)
      } finally {
        if (guest) await guest.page.getByTestId('guest-leave-button-mobile').click({ timeout: 5_000 }).catch(() => undefined)
      }
    })
  }
})
