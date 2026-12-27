import type { Browser, BrowserContext, Page } from '@playwright/test'
import { apiFetch, expectCallConnected, leaveAndClose, observeFor, responseString } from './helpers'
import { test } from './fixtures'
import { openPeople, type Person } from './reload-helpers'

// Diagnosis-only probe for macOS WebKit degradation across repeated Talk joins/leaves.
// Never fails on measurements (always green); reports [safari-probe] JSON lines for the job summary.
//   E2E_ONLY="--project=webkit safari-guests-probe.spec.ts" e2e/run.sh

test.describe.configure({ mode: 'serial' })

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
  transceivers?: number
  senders?: number
  m3Dir?: string | null
  audioTags?: number
  unreadable?: number
  packetsSent2s?: number
  linesHeard?: number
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
    const pc = window.__pcs.at(-1)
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

async function registerRotatingMember(owner: Page, username: string, password: string) {
  const invite = await apiFetch(owner, 'POST', '/api/admin/invites', { max_uses: 1 })
  return { username, password, code: responseString(invite, 'code') }
}

async function openMember(browser: Browser, username: string, password: string, inviteCode: string | null): Promise<{ context: BrowserContext, page: Page }> {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] })
  await context.addInitScript(() => { try { localStorage.setItem('mnema_dtx', 'false') } catch { /* ignore */ } })
  await context.addInitScript(probeInit)
  const page = await context.newPage()
  await page.goto('/')
  const login = await apiFetch(page, 'POST', '/api/auth/login', { username, password })
  if (login.status !== 200 && inviteCode) {
    await apiFetch(page, 'POST', '/api/auth/register', { username, password, invite_code: inviteCode })
  }
  await page.reload()
  return { context, page }
}

async function runLeg(browser: Browser, leg: string, stayerCount: number, cycles: number) {
  const t0 = Date.now()
  const stayers: Person[] = await openPeople(browser, stayerCount, () => t0)
  try {
    for (const p of stayers) {
      await p.context.addInitScript(probeInit)
      await p.page.reload()
    }
    const owner = stayers[0]!
    const talk = `Probe-${leg}-${Date.now().toString(36)}`
    await apiFetch(owner.page, 'POST', '/api/admin/channels', { name: talk, type: 'voice' })
    const rotUser = `rot_${leg}_${Date.now().toString(36)}`
    const rotPass = `pw-${rotUser}-probe`
    const reg = await registerRotatingMember(owner.page, rotUser, rotPass)

    for (const p of stayers) {
      await p.page.reload()
      await joinTalk(p.page, talk)
      await expectCallConnected(p.page, 20_000).catch(() => undefined)
    }

    let inviteCode: string | null = reg.code
    for (let cycle = 1; cycle <= cycles; cycle++) {
      const rot = await openMember(browser, rotUser, rotPass, inviteCode)
      inviteCode = null
      try {
        await joinTalk(rot.page, talk)
        await expectCallConnected(rot.page, 20_000).catch(() => undefined)
        await observeFor(rot.page, 2500)
        const samples = await Promise.all([
          ...stayers.map(p => samplePage(p.name, p.page)),
          samplePage('rotating', rot.page),
        ])
        console.log(`[safari-probe] ${JSON.stringify({ leg, cycle, stayers: stayerCount, samples })}`)
        if (samples.some(s => s.timedOut)) break
      } finally {
        await leaveAndClose([rot.context])
      }
    }
  } finally {
    await leaveAndClose(stayers.map(p => p.context))
  }
}

test('probe Leg A: 2 long-lived ordinary members + 1 rotating member x 6 cycles (3 WebKit processes)', async ({ browser }) => {
  test.setTimeout(300_000)
  await runLeg(browser, '3proc', 2, 6)
})

test('probe Leg B: 1 long-lived ordinary member + 1 rotating member x 6 cycles (2 WebKit processes)', async ({ browser }) => {
  test.setTimeout(240_000)
  await runLeg(browser, '2proc', 1, 6)
})
