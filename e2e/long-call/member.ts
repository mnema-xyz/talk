// One member: one browser with one page, in a process of its own so that it can live in a network of its own. Takes orders as
// JSON lines on stdin, answers on stdout, and writes what its page hears and sees twice a second to <out>/<name>.jsonl.
import { chromium, firefox, webkit, type Browser, type BrowserContext, type CDPSession, type Page } from '@playwright/test'
import { createWriteStream, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { installDevices, installProbe, type Look } from './page.ts'

export interface MemberConfig { name: string, browser: 'chromium' | 'firefox' | 'webkit', url: string, username: string, password: string, title: string, out: string, voice: string }
const config = JSON.parse(process.argv[2] ?? '{}') as MemberConfig
const STEP_MS = 500

const readings = createWriteStream(join(config.out, `${config.name}.jsonl`))
const log = createWriteStream(join(config.out, `${config.name}.log.jsonl`))
const note = (kind: string, text: string) => { log.write(`${JSON.stringify({ t: Date.now(), kind, text: text.slice(0, 600) })}\n`) }

let browser: Browser
let context: BrowserContext
let page: Page
let cdp: CDPSession | null = null

function launch(): Promise<Browser> {
  if (config.browser === 'webkit') return webkit.launch()
  if (config.browser === 'firefox') return firefox.launch({ firefoxUserPrefs: {
    'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true, 'media.volume_scale': '0.0',
    'media.navigator.audio.fake_frequency': 440, 'media.peerconnection.ice.obfuscate_host_addresses': false,
    // No service of the browser's maker is reachable here.
    'network.captive-portal-service.enabled': false, 'network.connectivity-service.enabled': false,
  } })
  return chromium.launch({ args: ['--mute-audio', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream=fps=7', `--use-file-for-fake-audio-capture=${config.voice}`, '--enable-precise-memory-info'] })
}

function overhear() {
  page.on('console', (message) => { if (['error', 'warning'].includes(message.type())) note(`console ${message.type()}`, message.text()) })
  page.on('pageerror', error => note('page error', `${error.message} ${error.stack ?? ''}`))
  page.on('crash', () => note('crash', 'the page crashed'))
  page.on('response', (response) => { if (response.status() >= 400) note('http', `${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`) })
  page.on('websocket', (socket) => {
    note('socket', 'opened')
    socket.on('close', () => note('socket', 'closed'))
    const frame = (way: string) => ({ payload }: { payload: string | Buffer }) => {
      const type = /"type":"([a-z_]+)"/.exec(String(payload).slice(0, 200))?.[1] ?? ''
      if (/voice|webrtc|media|camera|screen/.test(type) && !/speaking|ice_candidate|voice_activity/.test(type)) note(way, type)
    }
    socket.on('framesent', frame('sent'))
    socket.on('framereceived', frame('got'))
  })
}

/** The processes below this one: memory and processor time of the browser. */
function processes(): { rss: number, cpu: number, count: number } {
  const parents = new Map<number, number>()
  const stats = new Map<number, { rss: number, cpu: number }>()
  if (process.platform !== 'linux') return { rss: 0, cpu: 0, count: 0 }
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const fields = readFileSync(`/proc/${entry}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')
      parents.set(Number(entry), Number(fields[1]))
      let rss = Number(fields[21]) * 4096
      try { rss = Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${entry}/smaps_rollup`, 'utf8'))?.[1] ?? 0) * 1024 } catch { /* not ours to read */ }
      stats.set(Number(entry), { rss, cpu: Number(fields[11]) + Number(fields[12]) })
    } catch { /* it ended meanwhile */ }
  }
  const total = { rss: 0, cpu: 0, count: 0 }
  for (const [pid, stat] of stats) {
    let up: number | undefined = parents.get(pid)
    while (up && up !== process.pid) up = parents.get(up)
    if (up !== process.pid) continue
    total.rss += stat.rss
    total.cpu += stat.cpu / 100
    total.count++
  }
  return total
}

let reading = false
async function look() {
  // One question at a time: a page that is slow to answer is not asked again before it did.
  if (reading) return
  reading = true
  const asked = Date.now()
  const answer: Look | null | string = await Promise.race([
    page.evaluate(() => window.__long?.read() ?? null).catch((error: unknown) => String(error).slice(0, 80)),
    new Promise<string>((resolve) => { setTimeout(() => resolve('no answer'), 4000) }),
  ])
  reading = false
  readings.write(`${JSON.stringify(answer !== null && typeof answer === 'object' ? { ...answer, took: Date.now() - asked } : { t: asked, nothing: answer ?? 'loading' })}\n`)
}

async function memory() {
  const numbers: Record<string, number> = { t: Date.now(), ...processes() }
  if (cdp) {
    await cdp.send('HeapProfiler.collectGarbage').catch(() => undefined)
    const { metrics } = await cdp.send('Performance.getMetrics').catch(() => ({ metrics: [] }))
    for (const { name, value } of metrics) if (['JSHeapUsedSize', 'Nodes', 'JSEventListeners', 'Documents', 'AudioHandlers', 'MediaKeys', 'RTCPeerConnections'].includes(name)) numbers[name] = value
  }
  log.write(`${JSON.stringify({ kind: 'memory', ...numbers })}\n`)
}

type AppVoice = { isMuted: boolean, isCameraOn: boolean, isScreenSharing: boolean, currentChannelId: string | null, watchedScreens: Record<string, boolean>, audioBlocked: boolean }
const voice = () => page.evaluate(() => {
  const root = document.getElementById('app') as unknown as { __vue_app__?: { config: { globalProperties: { $pinia?: { state: { value: { voice?: AppVoice } } } } } } } | null
  const now = root?.__vue_app__?.config.globalProperties.$pinia?.state.value.voice
  return now ? { isMuted: now.isMuted, isCameraOn: now.isCameraOn, isScreenSharing: now.isScreenSharing, currentChannelId: now.currentChannelId, watching: Object.keys(now.watchedScreens).length, audioBlocked: now.audioBlocked } : null
})
async function settled(what: string, is: (now: NonNullable<Awaited<ReturnType<typeof voice>>>) => boolean, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const now = await voice().catch(() => null)
    if (now && is(now)) return
    await new Promise(resolve => { setTimeout(resolve, 100) })
  }
  throw new Error(`${what}: not within ${ms / 1000} s`)
}
const press = (name: string) => page.getByRole('button', { name, exact: true }).first().click({ timeout: 15_000 })

const orders: Record<string, (...args: never[]) => Promise<unknown>> = {
  async open() {
    browser = await launch()
    context = await browser.newContext({
      baseURL: config.url, locale: 'en-US', ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1200, height: 700 },
      ...(config.browser === 'firefox' ? {} : { permissions: ['microphone', 'camera'] }),
    })
    const answer = await context.request.post('/api/auth/login', { data: { username: config.username, password: config.password }, headers: { origin: config.url } })
    if (!answer.ok()) throw new Error(`sign in: HTTP ${answer.status()}`)
    await context.addInitScript(installDevices, { firefox: config.browser === 'firefox' })
    await context.addInitScript(installProbe)
    page = await context.newPage()
    overhear()
    await page.goto('/', { timeout: 60_000 })
    await page.locator('[data-channel-type="voice"]', { hasText: config.title }).waitFor({ timeout: 30_000 })
    if (config.browser === 'chromium') {
      cdp = await context.newCDPSession(page)
      await cdp.send('Performance.enable')
    }
    setInterval(() => void look(), STEP_MS)
    setInterval(() => void memory(), 60_000)
    void memory()
    return { version: browser.version(), agent: await page.evaluate(() => navigator.userAgent) }
  },
  async join() {
    await page.locator('[data-channel-type="voice"]', { hasText: config.title }).click({ timeout: 15_000 })
    await settled('join', now => now.currentChannelId !== null, 30_000)
  },
  /** Calls the other member of a conversation, or takes their call. */
  async call(dm: string) {
    await page.locator(`[data-dm="${dm}"]`).getByTestId('dm-open').click({ timeout: 15_000 })
    await page.getByTestId('dm-start-talk').click({ timeout: 15_000 })
    await settled('call', now => now.currentChannelId !== null, 30_000)
  },
  async answer() {
    await page.getByTestId('incoming-call-join').click({ timeout: 30_000 })
    await settled('answer', now => now.currentChannelId !== null, 30_000)
  },
  async leave() {
    await press('Leave')
    await settled('leave', now => now.currentChannelId === null)
  },
  // Already as wished: a second click would turn it round.
  async mute(on: boolean) {
    if ((await voice())?.isMuted === on) return 'already'
    await press(on ? 'Mute' : 'Unmute')
    return settled('mute', now => now.isMuted === on)
  },
  async camera(on: boolean) {
    if ((await voice())?.isCameraOn === on) return 'already'
    await press(on ? 'Turn on camera' : 'Turn off camera')
    return settled('camera', now => now.isCameraOn === on)
  },
  async share(on: boolean) {
    if ((await voice())?.isScreenSharing === on) return 'already'
    await page.getByTestId('voice-panel-share').click({ timeout: 15_000 })
    if (on) {
      const submit = page.getByTestId('stream-modal-submit')
      await submit.waitFor({ timeout: 1500 }).then(() => submit.click(), () => undefined)
    }
    return settled('share', now => now.isScreenSharing === on)
  },
  async watch() {
    await page.getByTestId('screen-card-action').first().click({ timeout: 30_000 })
    await settled('watch', now => now.watching > 0)
  },
  async reload() {
    await page.reload({ waitUntil: 'commit', timeout: 60_000 })
  },
  async back() {
    // Whether the page came back into the Talk by itself.
    await settled('back in the Talk', now => now.currentChannelId !== null, 45_000)
  },
  async inside() { return (await voice())?.currentChannelId ?? null },
  async unblock() {
    const now = await voice()
    if (now?.audioBlocked) await page.locator('button.fixed.bottom-4').click({ timeout: 5000 })
    return now?.audioBlocked ?? null
  },
  async shot(name: string) { await page.screenshot({ path: join(config.out, `${config.name}-${name}.png`), timeout: 15_000 }) },
  async close() {
    await memory()
    await Promise.race([browser.close(), new Promise(resolve => { setTimeout(resolve, 10_000) })])
    await Promise.all([readings, log].map(stream => new Promise(resolve => { stream.end(resolve) })))
  },
}

const say = (line: unknown) => { process.stdout.write(`${JSON.stringify(line)}\n`) }
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, order, args } = JSON.parse(line) as { id: number, order: string, args: never[] }
  void Promise.resolve().then(() => orders[order]?.(...args)).then(
    result => say({ id, ok: true, result: result ?? null }),
    (error: unknown) => {
      note('order failed', `${order}: ${String(error)}`)
      say({ id, ok: false, error: String(error).slice(0, 500) })
    },
  ).finally(() => { if (order === 'close') process.exit(0) })
}).on('close', () => process.exit(0))
say({ ready: true, net: process.platform === 'linux' ? readlinkSync('/proc/self/ns/net') : '' })
