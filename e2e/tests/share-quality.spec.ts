// What a viewer really gets of a shared screen, second by second, and what the sharer's browser says about it: size,
// frames, bitrate, freezes, the limit the encoder names and the estimate it works with. A measurement, not a test of the
// suite: it runs only with SHARE_QUALITY=1 (see doc/netsim.md). Frame rates mean something only on a computer that is not
// full, so every row carries the load average.
//   SHARE_QUALITY=1 SHARE_CASES=default,gaming SHARE_CHANNEL=chrome E2E_ONLY="--project=chromium share-quality" e2e/run.sh
import type { Browser, Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { randomBytes } from 'node:crypto'
import { apiFetch, observeFor, responseString } from './helpers'
import { test, expect } from './fixtures'

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
const OUT = process.env.SHARE_OUT ?? '/tmp/share-quality.jsonl'
const SECONDS = Number(process.env.SHARE_SECONDS ?? 25)
const CHANNEL = `Share ${randomBytes(4).toString('hex')}`

test.use(process.env.SHARE_CHANNEL ? { channel: process.env.SHARE_CHANNEL } : {})

interface Case { quality: Record<string, unknown>; layer?: 'auto' | 0 | 1 | 2; both?: boolean; size?: [number, number]; ratio?: number; link?: Record<string, number>; uplink?: Record<string, number>; then?: Record<string, number> }
const LINE = { delayMs: 15, jitterMs: 5, keepOrder: 1 }
const CASES: Record<string, Case> = {
  default: { quality: { resolution: 1080, fps: 30 } },
  macbook: { quality: { resolution: 1080, fps: 30 }, size: [3024, 1964] },
  macbook720: { quality: { resolution: 720, fps: 30, custom: true }, size: [3024, 1964] },
  gaming: { quality: { resolution: 1440, fps: 60 } },
  gaming1x: { quality: { resolution: 1440, fps: 60 }, ratio: 1 },
  gaming720: { quality: { resolution: 1440, fps: 60 }, layer: 1 },
  gaming480: { quality: { resolution: 1440, fps: 60 }, layer: 2 },
  gamingBoth: { quality: { resolution: 1440, fps: 60 }, both: true },
  screen: { quality: { resolution: 'source', fps: 15 } },
  hd60: { quality: { resolution: 1080, fps: 60, custom: true } },
  smooth720: { quality: { resolution: 720, fps: 30, custom: true, optimize: 'motion' } },
  sharp720: { quality: { resolution: 720, fps: 30, custom: true, optimize: 'detail' } },
  fast720: { quality: { resolution: 720, fps: 60, custom: true } },
  default720: { quality: { resolution: 1080, fps: 30 }, layer: 1 },
  default480: { quality: { resolution: 1080, fps: 30 }, layer: 2 },
  defaultBoth: { quality: { resolution: 1080, fps: 30 }, both: true },
}
const chosen = (process.env.SHARE_CASES ?? Object.keys(CASES).join(',')).split(',')

// A moving scene with grain, as a game has, 2560 by 1440 unless the case says otherwise, at 60 frames a second; captured as the picker would, with the constraints of the call.
const fakeGame = ([W, H]: [number, number]) => {
  MediaDevices.prototype.getDisplayMedia = async (options?: DisplayMediaStreamOptions) => {
    const canvas = Object.assign(document.createElement('canvas'), { width: W, height: H })
    const scene = Object.assign(document.createElement('canvas'), { width: W * 2, height: H })
    const ctx = canvas.getContext('2d', { alpha: false }), far = scene.getContext('2d')
    if (!ctx || !far) throw new Error('Canvas 2D context unavailable')
    const image = far.createImageData(W * 2, H)
    let r = 7
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W * 2; x++) {
        const i = (y * W * 2 + x) * 4
        if (x % 4 === 0) r = (r * 1103515245 + 12345) & 0x7fffffff
        const v = (Math.sin(x / 60) + Math.cos(y / 40)) * 50 + 128 + (r >> 16) % 50
        image.data[i] = v; image.data[i + 1] = v * 0.8; image.data[i + 2] = 255 - v; image.data[i + 3] = 255
      }
    }
    far.putImageData(image, 0, 0)
    let n = 0
    setInterval(() => {
      n++
      ctx.drawImage(scene, -((n * 14) % W), 0)
      ctx.fillStyle = '#fff'
      for (let k = 0; k < 40; k++) ctx.fillRect((k * 97 + n * 23) % W, (k * 61 + n * 11) % H, 60, 60)
    }, 1000 / 60)
    const stream = canvas.captureStream(60)
    const video = options?.video
    // Firefox cannot constrain a canvas; the app then lets the encoder scale.
    if (typeof video === 'object') await stream.getVideoTracks()[0]?.applyConstraints(video).catch(() => undefined)
    return stream
  }
}

type Row = Record<string, number | string>
/** Every video line of the page that carries something, with running totals; the caller takes the differences. */
async function lines(page: Page): Promise<Record<string, Row>> {
  return page.evaluate(async () => {
    const out: Record<string, Row> = {}
    for (const [n, pc] of window.__pcs.entries()) {
      if (pc.connectionState === 'closed') continue
      const report = await pc.getStats()
      let available = 0, rtt = 0
      for (const s of report.values()) if (s.type === 'candidate-pair' && s.nominated) { available = s.availableOutgoingBitrate ?? 0; rtt = s.currentRoundTripTime ?? 0 }
      for (const s of report.values()) {
        if (s.kind !== 'video') continue
        const codec = (report.get(s.codecId)?.mimeType ?? '').replace('video/', '')
        if (s.type === 'inbound-rtp' && s.bytesReceived > 0) {
          out[`in${n}-${s.id}`] = { dir: 'in', codec, w: s.frameWidth ?? 0, h: s.frameHeight ?? 0, frames: s.framesDecoded ?? 0, bytes: s.bytesReceived, qp: s.qpSum ?? 0, freezes: s.freezeCount ?? 0, frozen: s.totalFreezesDuration ?? 0, jb: s.jitterBufferDelay ?? 0, jbn: s.jitterBufferEmittedCount ?? 0, pli: s.pliCount ?? 0, nack: s.nackCount ?? 0, lost: s.packetsLost ?? 0, dropped: s.framesDropped ?? 0, keys: s.keyFramesDecoded ?? 0, impl: s.decoderImplementation ?? '' }
        } else if (s.type === 'outbound-rtp' && s.bytesSent > 0) {
          const source = report.get(s.mediaSourceId)
          out[`out${n}-${s.id}`] = { dir: 'out', codec, w: s.frameWidth ?? 0, h: s.frameHeight ?? 0, frames: s.framesEncoded ?? 0, bytes: s.bytesSent, qp: s.qpSum ?? 0, limit: s.qualityLimitationReason ?? '', target: s.targetBitrate ?? 0, ms: s.totalEncodeTime ?? 0, delay: s.totalPacketSendDelay ?? 0, pli: s.pliCount ?? 0, keys: s.keyFramesEncoded ?? 0, src: source?.framesPerSecond ?? 0, srcw: source?.width ?? 0, impl: s.encoderImplementation ?? '', available, rtt, changes: s.qualityLimitationResolutionChanges ?? 0, active: String(s.active ?? '') }
        }
      }
    }
    return out
  })
}

/** What the page's connection says it could send, and what it sends. */
async function estimate(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const out: string[] = []
    for (const pc of window.__pcs) for (const s of (await pc.getStats()).values()) if (s.type === 'candidate-pair' && s.nominated) out.push(`${pc.connectionState} avl${Math.round((s.availableOutgoingBitrate ?? 0) / 1000)} sent ${s.bytesSent} in ${s.packetsSent} rtt ${s.currentRoundTripTime}`)
    return out.join(' | ')
  })
}

const num = (row: Row | undefined, key: string) => Number(row?.[key] ?? 0)
function step(now: Row, before: Row | undefined, seconds: number): Row {
  const d = (key: string) => num(now, key) - num(before, key)
  const frames = d('frames')
  const common = { dir: String(now.dir), codec: String(now.codec), size: `${now.w}x${now.h}`, fps: Math.round(frames / seconds), kbps: Math.round(d('bytes') * 8 / 1000 / seconds), qp: frames > 0 ? Math.round(d('qp') / frames) : 0, pli: d('pli'), keys: d('keys'), impl: String(now.impl) }
  if (now.dir === 'in') return { ...common, freezes: d('freezes'), frozen: Math.round(d('frozen') * 1000), jb: d('jbn') > 0 ? Math.round(d('jb') * 1000 / d('jbn')) : 0, nack: d('nack'), lost: d('lost'), dropped: d('dropped') }
  return { ...common, limit: String(now.limit), target: Math.round(num(now, 'target') / 1000), available: Math.round(num(now, 'available') / 1000), ms: frames > 0 ? Math.round(d('ms') * 1000 / frames) : 0, src: `${now.srcw}@${Math.round(num(now, 'src'))}`, rtt: Math.round(num(now, 'rtt') * 1000), changes: num(now, 'changes') }
}
const show = (r: Row) => r.dir === 'in'
  ? `in ${r.codec} ${r.size} ${r.fps}fps ${r.kbps}k qp${r.qp} jb${r.jb} frz${r.freezes}/${r.frozen}ms pli${r.pli} nack${r.nack} lost${r.lost} drop${r.dropped}`
  : `out ${r.codec} ${r.size} ${r.fps}fps ${r.kbps}k qp${r.qp} ${r.limit} tgt${r.target} avl${r.available} ${r.ms}ms src${r.src} pli${r.pli} key${r.keys} ${r.impl}`

async function signIn(page: Page, username: string, password: string) {
  await page.goto('/')
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Benutzername').fill(username)
  await dialog.getByLabel('Passwort').fill(password)
  await dialog.getByRole('button', { name: 'Anmelden' }).click()
  await expect(dialog).toBeHidden()
}

async function member(browser: Browser, ratio: number, quality: Record<string, unknown>, size: [number, number] = [2560, 1440]) {
  const context = await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1600, height: 1000 }, deviceScaleFactor: ratio })
  await context.addInitScript(fakeGame, size)
  await context.addInitScript((q) => { try { localStorage.setItem('mnema_screen_quality', JSON.stringify(q)) } catch { /* a frame without storage */ } }, quality)
  return { context, page: await context.newPage() }
}

interface Relay { process: ChildProcess; client: number; server: number; set: (settings: Record<string, number>) => Promise<unknown> }
async function startRelay(): Promise<Relay> {
  const process = spawn('node', ['netsim/relay.ts'], { cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'inherit'] })
  const ports: { client: number, server: number, ctl: number } = await new Promise(resolve => process.stdout.once('data', d => resolve(JSON.parse(String(d)))))
  return { process, ...ports, set: settings => fetch(`http://127.0.0.1:${ports.ctl}/set`, { method: 'POST', body: JSON.stringify(settings) }) }
}

/** Sends a page's media through the relay: each side is shown the relay's port instead of the other's. */
async function through(page: Page, relay: Relay) {
  let known = false, own = false
  const toRelay = (line: string) => {
    const port = /^(?:a=)?candidate:\S+ \d+ udp \d+ \S+ (\d+) typ host/.exec(line)?.[1]
    if (port && !known) { known = true; void relay.set({ serverPort: Number(port) }) }
    return line.replace(/^((?:a=)?candidate:\S+ \d+ udp \d+ )\S+ \d+( typ host.*)$/, `$1127.0.0.1 ${relay.client}$2`)
  }
  const fromRelay = (line: string) => line.replace(/^((?:a=)?candidate:\S+ \d+ udp \d+ )\S+ \d+( typ .*)$/, `$1127.0.0.1 ${relay.server}$2`)
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer()
    server.onMessage((msg) => {
      if (typeof msg !== 'string') return ws.send(msg)
      const ev = JSON.parse(msg) as { type: string, payload?: { candidate?: string, sdp?: string } }
      if (ev.type === 'webrtc_candidate' && ev.payload?.candidate) ev.payload.candidate = toRelay(ev.payload.candidate)
      else if (ev.type === 'webrtc_offer' && ev.payload?.sdp) ev.payload.sdp = ev.payload.sdp.split('\r\n').map(toRelay).join('\r\n')
      else return ws.send(msg)
      ws.send(JSON.stringify(ev))
    })
    ws.onMessage((msg) => {
      if (typeof msg !== 'string') return server.send(msg)
      const ev = JSON.parse(msg) as { type: string, payload?: { candidate?: string, sdp?: string } }
      if (ev.type === 'webrtc_candidate' && ev.payload?.candidate) {
        if (own || !/ udp /.test(ev.payload.candidate) || / typ (relay|srflx)/.test(ev.payload.candidate)) return
        own = true
        ev.payload.candidate = fromRelay(ev.payload.candidate)
        return server.send(JSON.stringify(ev))
      }
      if (ev.type === 'webrtc_answer' && ev.payload?.sdp) {
        ev.payload.sdp = ev.payload.sdp.split('\r\n').filter(l => !l.startsWith('a=candidate:')).join('\r\n')
        return server.send(JSON.stringify(ev))
      }
      server.send(msg)
    })
  })
}

for (const name of chosen) {
  test(`share quality ${name}`, async ({ browser }) => {
    test.skip(!process.env.SHARE_QUALITY, 'a measurement, not a test: run it with SHARE_QUALITY=1')
    test.setTimeout((SECONDS + 120) * 1000)
    const plan = CASES[name.replace(/\+.*$/, '')]
    if (!plan) throw new Error(`unknown case ${name}`)
    // "+loss" and "+up3000" put the viewer's or the sharer's side behind the relay.
    const down = /\+line/.test(name) ? { ...LINE } : /\+loss/.test(name) ? { ...LINE, loss: 0.01 } : null
    const rate = /\+up(\d+)/.exec(name)?.[1]
    const up = /\+uloss/.test(name) ? { ...LINE, upLoss: 0.01 } : rate ? { ...LINE, upRateKbps: Number(rate) } : /\+uline/.test(name) ? { ...LINE } : null
    const relays: Relay[] = []
    const owner = await member(browser, 1, plan.quality)
    const a = await member(browser, plan.ratio ?? 2, plan.quality, plan.size)
    const b = await member(browser, plan.ratio ?? 2, plan.quality, plan.size)
    try {
      if (down) { const r = await startRelay(); relays.push(r); await through(b.page, r); await r.set(down) }
      if (up) { const r = await startRelay(); relays.push(r); await through(a.page, r); await r.set(up) }
      // Every case has members of its own, so cases can run side by side.
      await signIn(owner.page, ADMIN_USER, ADMIN_PASSWORD)
      const created = await apiFetch(owner.page, 'POST', '/api/admin/channels', { name: `${name} ${CHANNEL}`, type: 'voice' })
      expect(created.status).toBe(201)
      await Promise.all([a, b].map(async ({ page }, i) => {
        const invite = await apiFetch(owner.page, 'POST', '/api/admin/invites', { max_uses: 1 })
        await page.goto('/')
        const id = `share_${randomBytes(4).toString('hex')}_${i}`
        expect((await apiFetch(page, 'POST', '/api/auth/register', { username: id, password: randomBytes(12).toString('hex'), invite_code: responseString(invite, 'code') })).status).toBe(201)
        await page.reload()
      }))
      for (const { page } of [a, b]) {
        await page.locator('[data-channel-type="voice"]', { hasText: `${name} ${CHANNEL}` }).click()
        await expect(page.getByRole('button', { name: 'Verlassen' }).first()).toBeVisible()
      }
      // People talk before they share: the estimate the share starts with is the one the sound left.
      for (let s = 0, idle = Number(process.env.SHARE_IDLE ?? 8); s < idle; s++) {
        if (s === idle - 1) console.log(`${name} idle ${s}s ${await estimate(a.page)}`)
        await observeFor(a.page, 1000)
      }
      await a.page.getByRole('button', { name: 'Bildschirm teilen' }).first().click()
      if (plan.both) await b.page.getByRole('button', { name: 'Bildschirm teilen' }).first().click()
      const watch = async (page: Page) => {
        await page.getByTestId('screen-card').getByRole('button', { name: 'Ansehen' }).first().click()
        await expect(page.getByTestId('stage')).toBeVisible({ timeout: 20_000 })
      }
      await watch(b.page)
      if (plan.both) await watch(a.page)
      const layer = plan.layer ?? 'auto'
      if (layer !== 'auto') {
        await b.page.getByTestId('screen-layer-button').click()
        await b.page.locator(`[data-menu-item="layer-${layer}"]`).click()
        await b.page.keyboard.press('Escape')
      }
      console.log(`== ${name} load ${loadavg().map(l => l.toFixed(1)).join(' ')}`)
      let before = await Promise.all([lines(a.page), lines(b.page)]), at = Date.now()
      const started = at
      for (let s = 1; s <= SECONDS; s++) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, started + s * 1000 - Date.now())))
        const now = await Promise.all([lines(a.page), lines(b.page)]), t = Date.now()
        const rows = now.map((side, i) => Object.entries(side).map(([id, row]) => step(row, before[i]?.[id], (t - at) / 1000)).filter(r => Number(r.kbps) > 0))
        const label = await b.page.getByTestId('screen-layer-label').textContent().catch(() => '')
        appendFileSync(OUT, `${JSON.stringify({ case: name, run: CHANNEL, build: process.env.SHARE_BUILD ?? '', channel: process.env.SHARE_CHANNEL ?? browser.browserType().name(), s, load: loadavg()[0], label, a: rows[0], b: rows[1] })}\n`)
        if ([1, 3, 5, 10].includes(s) || s % 5 === 0) console.log(`${name} ${String(s).padStart(3)}s [${label}] load ${loadavg()[0]?.toFixed(1)}\n${rows.flatMap((side, i) => (side ?? []).map(r => `      ${i ? 'B' : 'A'} ${show(r)}`)).join('\n')}`)
        before = now
        at = t
      }
      await apiFetch(owner.page, 'DELETE', `/api/admin/channels/${responseString(created, 'id')}`)
    } finally {
      relays.forEach(r => r.process.kill())
      await b.context.close()
      await a.context.close()
      await owner.context.close()
    }
  })
}
