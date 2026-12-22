// Real browsers and the real bandwidth estimator on a bad link: one sharer with
// three layers, viewer A behind a userspace UDP relay with loss, burst loss,
// delay and a rate limit (e2e/netsim/relay.mjs), viewer B on a clean path as a
// control. Not part of the suite: it runs only with NETSIM=1 and writes one JSON
// line per second and scenario to NETSIM_OUT (see doc/netsim.md).
//   NETSIM=1 NETSIM_OUT=/tmp/out.jsonl NETSIM_SCENARIOS=loss0,loss1 e2e/run.sh
import type { Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { apiFetch, responseString, suiteMember } from './helpers'
import { test, expect } from './fixtures'

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
const OUT = process.env.NETSIM_OUT ?? '/tmp/netsim.jsonl'
const suffix = Date.now().toString(36)
const CHANNEL = `Netsim ${suffix}`
const VIEWER_B = `netsim_b_${suffix}`
const PASSWORD = `pw-${suffix}-${randomBytes(8).toString('hex')}`

interface Link { loss?: number, rateKbps?: number, burstEveryMs?: number, burstMs?: number, delayMs?: number, jitterMs?: number }
interface Phase { seconds: number, link: Link }
interface Scenario { name: string, phases: Phase[], warmTop?: boolean }

const OPEN: Link = { loss: 0, rateKbps: 0, burstEveryMs: 0, burstMs: 0, delayMs: 20, jitterMs: 0 }
const SQUEEZE: Phase = { seconds: 25, link: { ...OPEN, rateKbps: 300 } }
const steady = (name: string, loss: number, seconds = 90): Scenario => ({ name, phases: [SQUEEZE, { seconds, link: { ...OPEN, loss, jitterMs: loss > 0 ? 15 : 0 } }] })
const SCENARIOS: Scenario[] = [
  steady('loss0', 0), steady('loss0.5', 0.005), steady('loss1', 0.01), steady('loss2', 0.02), steady('loss5', 0.05),
  ...[0.002, 0.005, 0.01, 0.02].map(loss => ({ name: `start${loss * 100}`, warmTop: true, phases: [{ seconds: 75, link: { ...OPEN, loss, jitterMs: 15 } }] })),
  { name: 'startjitter', warmTop: true, phases: [{ seconds: 75, link: { ...OPEN, jitterMs: 15 } }] },
  steady('long0', 0, 180), steady('long1', 0.01, 180), steady('long2', 0.02, 180),
  { name: 'drop300k', warmTop: true, phases: [{ seconds: 25, link: OPEN }, { seconds: 30, link: { ...OPEN, rateKbps: 300 } }, { seconds: 60, link: OPEN }] },
  { name: 'bursts', phases: [SQUEEZE, { seconds: 90, link: { ...OPEN, burstEveryMs: 10_000, burstMs: 400 } }] },
  { name: 'congested700k-loss2', phases: [SQUEEZE, { seconds: 100, link: { ...OPEN, rateKbps: 700, loss: 0.02 } }] },
  { name: 'congested1300k-loss2', phases: [SQUEEZE, { seconds: 100, link: { ...OPEN, rateKbps: 1300, loss: 0.02 } }] },
]
const chosen = (process.env.NETSIM_SCENARIOS ?? SCENARIOS.map(s => s.name).join(',')).split(',')

const fakeScreen = () => {
  MediaDevices.prototype.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 1280
    canvas.height = 720
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas 2D context unavailable')
    let n = 0
    setInterval(() => {
      ctx.fillStyle = `hsl(${(n * 3) % 360} 60% 40%)`
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = '#fff'
      ctx.font = '48px sans-serif'
      for (let i = 0; i < 12; i++) ctx.fillText(`layers ${n} ${i}`, 40 + ((n * 7 + i * 90) % 800), 60 + i * 55)
      n++
    }, 33)
    return canvas.captureStream(30)
  }
}

async function signIn(page: Page, username: string, password: string) {
  await page.goto('/')
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Benutzername').fill(username)
  await dialog.getByLabel('Passwort').fill(password)
  await dialog.getByRole('button', { name: 'Anmelden' }).click()
  await expect(dialog).toBeHidden()
}

// What a page's peer connections report, summed per kind.
async function stats(page: Page) {
  return page.evaluate(async () => {
    const out = { w: 0, h: 0, decoded: 0, keyDecoded: 0, freezes: 0, freezeSecs: 0, pli: 0, nack: 0, bytes: 0, lost: 0, recv: 0, dropped: 0, aConc: 0, aSamples: 0, aLost: 0, aJit: 0, kfEnc: 0, pliIn: 0, sentBytes: 0 }
    for (const pc of window.__pcs) {
      for (const s of (await pc.getStats()).values()) {
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          out.w = Math.max(out.w, s.frameWidth ?? 0); out.h = Math.max(out.h, s.frameHeight ?? 0)
          out.decoded += s.framesDecoded ?? 0; out.keyDecoded += s.keyFramesDecoded ?? 0
          out.freezes += s.freezeCount ?? 0; out.freezeSecs += s.totalFreezesDuration ?? 0
          out.pli += s.pliCount ?? 0; out.nack += s.nackCount ?? 0; out.bytes += s.bytesReceived ?? 0
          out.lost += s.packetsLost ?? 0; out.recv += s.packetsReceived ?? 0; out.dropped += s.framesDropped ?? 0
        } else if (s.type === 'inbound-rtp' && s.kind === 'audio') {
          out.aConc += s.concealedSamples ?? 0; out.aSamples += s.totalSamplesReceived ?? 0
          out.aLost += s.packetsLost ?? 0; out.aJit = Math.max(out.aJit, s.jitter ?? 0)
        } else if (s.type === 'outbound-rtp' && s.kind === 'video') {
          out.kfEnc += s.keyFramesEncoded ?? 0; out.pliIn += s.pliCount ?? 0; out.sentBytes += s.bytesSent ?? 0
        }
      }
    }
    return out
  })
}

const rewriteCandidate = (line: string, port: number) => line.replace(/^(candidate:\S+ \d+ udp \d+ )\S+ \d+( typ host.*)$/, `$1127.0.0.1 ${port}$2`)

test('layers over a bad link, real browsers', async ({ browser }) => {
  test.skip(!process.env.NETSIM, 'a measurement, not a test: run it with NETSIM=1')
  test.setTimeout(3 * 60 * 60 * 1000)
  const relay = spawn('node', ['netsim/relay.mjs'], { cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'inherit'] })
  const ports: { client: number, server: number, ctl: number } = await new Promise((resolve) => relay.stdout.once('data', d => resolve(JSON.parse(String(d)))))
  const setLink = (link: Link) => fetch(`http://127.0.0.1:${ports.ctl}/set`, { method: 'POST', body: JSON.stringify(link) })
  const relayState = async () => (await fetch(`http://127.0.0.1:${ports.ctl}/state`)).json() as Promise<{ stat: Record<string, number> }>
  try {
    const sharerCtx = await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1400, height: 900 } })
    const aCtx = await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 })
    const bCtx = await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1400, height: 700 }, deviceScaleFactor: 1 })
    await sharerCtx.addInitScript(fakeScreen)
    const sharer = await sharerCtx.newPage()
    const a = await aCtx.newPage()
    const b = await bCtx.newPage()

    // Viewer A reaches the SFU only through the relay: the server's UDP candidate
    // is shown to it as the relay's browser-facing port, and its own candidate is
    // shown to the server as the relay's server-facing port.
    let seenServer = false
    let sentOwn = false
    await a.routeWebSocket(/\/api\/ws/, (ws) => {
      const server = ws.connectToServer()
      server.onMessage((msg) => {
        if (typeof msg !== 'string') return ws.send(msg)
        const ev = JSON.parse(msg) as { type: string, payload?: { candidate?: string, sdp?: string } }
        if (ev.type === 'webrtc_candidate' && ev.payload?.candidate) {
          const m = /^candidate:\S+ \d+ udp \d+ \S+ (\d+) typ host/.exec(ev.payload.candidate)
          if (!m) return // only the loopback UDP host candidate of the SFU is kept
          if (!seenServer) { seenServer = true; void setLink({ serverPort: Number(m[1]) } as Link) }
          ev.payload.candidate = rewriteCandidate(ev.payload.candidate, ports.client)
          return ws.send(JSON.stringify(ev))
        }
        if (ev.type === 'webrtc_offer' && ev.payload?.sdp) {
          ev.payload.sdp = ev.payload.sdp.split('\r\n').map((l) => {
            const m = /^a=candidate:\S+ \d+ udp \d+ \S+ (\d+) typ host/.exec(l)
            if (m && !seenServer) { seenServer = true; void setLink({ serverPort: Number(m[1]) } as Link) }
            return m ? rewriteCandidate(l.slice(2), ports.client).replace(/^/, 'a=') : l
          }).join('\r\n')
          return ws.send(JSON.stringify(ev))
        }
        ws.send(msg)
      })
      ws.onMessage((msg) => {
        if (typeof msg !== 'string') return server.send(msg)
        const ev = JSON.parse(msg) as { type: string, payload?: { candidate?: string, sdp?: string } }
        if (ev.type === 'webrtc_candidate' && ev.payload?.candidate) {
          if (!/ udp /.test(ev.payload.candidate) || / typ (relay|srflx)/.test(ev.payload.candidate) || sentOwn) return
          sentOwn = true
          ev.payload.candidate = ev.payload.candidate.replace(/^(candidate:\S+ \d+ udp \d+ )\S+ \d+( typ .*)$/, `$1127.0.0.1 ${ports.server}$2`)
          return server.send(JSON.stringify(ev))
        }
        if (ev.type === 'webrtc_answer' && ev.payload?.sdp) {
          let kept = false
          ev.payload.sdp = ev.payload.sdp.split('\r\n').filter((l) => {
            if (!l.startsWith('a=candidate:')) return true
            if (kept || !/ udp /.test(l)) return false
            kept = true
            return true
          }).map(l => l.startsWith('a=candidate:') ? 'a=' + l.slice(2).replace(/^(candidate:\S+ \d+ udp \d+ )\S+ \d+( typ .*)$/, `$1127.0.0.1 ${ports.server}$2`) : l).join('\r\n')
          return server.send(JSON.stringify(ev))
        }
        server.send(msg)
      })
    })

    await signIn(sharer, ADMIN_USER, ADMIN_PASSWORD)
    const created = await apiFetch(sharer, 'POST', '/api/admin/channels', { name: CHANNEL, type: 'voice' })
    expect(created.status).toBe(201)
    await a.goto('/')
    const inviteA = await apiFetch(sharer, 'POST', '/api/admin/invites', { max_uses: 1 })
    expect((await apiFetch(a, 'POST', '/api/auth/register', { username: suiteMember.username, password: suiteMember.password, invite_code: responseString(inviteA, 'code') })).status).toBe(201)
    await a.reload()
    const inviteB = await apiFetch(sharer, 'POST', '/api/admin/invites', { max_uses: 1 })
    await b.goto('/')
    expect((await apiFetch(b, 'POST', '/api/auth/register', { username: VIEWER_B, password: PASSWORD, invite_code: responseString(inviteB, 'code') })).status).toBe(201)
    await b.reload()

    const sidebarVoice = (page: Page) => page.locator('[data-channel-type="voice"]', { hasText: CHANNEL })
    for (const page of [sharer, a, b]) {
      await sidebarVoice(page).click()
      await expect(page.getByRole('button', { name: 'Verlassen' }).first()).toBeVisible()
    }
    await sharer.getByRole('button', { name: 'Bildschirm teilen' }).first().click()
    for (const page of [a, b]) {
      await page.getByTestId('screen-card').getByRole('button', { name: 'Ansehen' }).click()
      await expect(page.getByTestId('stage')).toBeVisible({ timeout: 20_000 })
    }
    await setLink(OPEN)
    await expect.poll(async () => (await stats(a)).w, { timeout: 60_000, message: 'viewer A never got a picture through the relay' }).toBe(1280)
    const via = await relayState()
    console.log(`[netsim] relay carried ${via.stat.down} packets to A so far`)
    expect(via.stat.down).toBeGreaterThan(100)

    // E2EE: every video and audio line of the sharer and of A is sealed.
    const sealed = async (page: Page) => page.evaluate(() => {
      const t = window.__pcs.flatMap(pc => [...pc.getSenders().map(s => s.track?.kind ? !!s.transform : null), ...pc.getReceivers().map(r => (r.track.kind ? !!r.transform : null))]).filter(x => x !== null)
      return { total: t.length, sealed: t.filter(Boolean).length }
    })

    const write = (row: Record<string, unknown>) => appendFileSync(OUT, `${JSON.stringify(row)}\n`)
    for (const name of chosen) {
      const sc = SCENARIOS.find(s => s.name === name)
      if (!sc) continue
      if (sc.warmTop) {
        await setLink(OPEN)
        await expect.poll(async () => (await stats(a)).w, { timeout: 90_000 }).toBe(1280)
      }
      console.log(`[netsim] scenario ${sc.name}`)
      let t = 0
      for (const [i, phase] of sc.phases.entries()) {
        await setLink(phase.link)
        for (let s = 0; s < phase.seconds; s++) {
          const [sa, sb, ss, rs] = await Promise.all([stats(a), stats(b), stats(sharer), relayState()])
          write({ scenario: sc.name, phase: i, t: t++, at: Date.now(), a: sa, b: sb, sharer: ss, relay: rs.stat })
          await new Promise(r => setTimeout(r, 1000 - 50))
        }
      }
    }
    write({ final: true, sealedA: await sealed(a), sealedSharer: await sealed(sharer), sealedB: await sealed(b) })
    for (const page of [a, b, sharer]) await page.getByRole('button', { name: 'Verlassen' }).first().click().catch(() => {})
    await apiFetch(sharer, 'DELETE', `/api/admin/channels/${responseString(created, 'id')}`).catch(() => {})
  } finally {
    relay.kill()
  }
})
