import type { APIRequestContext, Page } from '@playwright/test'
import { test, expect } from './fixtures'

// The permission to send ends inside the frame worker (web/src/lib/media/sendPermit.ts), so a page that is frozen stops
// sending too. Here the worker that ships runs in the real engine, with its clock and its crypto. The frames come
// from a stream instead of a call: Playwright's Linux WebKit has no RTCRtpScriptTransform.

const LEASE_MS = 1500
const PLACE = '/frame-worker-permit/'

// The name of the shipped worker, asked from the server: a script's name stands in the page or in a script that loads it.
// CI's test machines have the binary only, no web/dist.
async function workerFile(request: APIRequestContext) {
  const seen = new Set<string>()
  let open = ['/']
  while (open.length > 0) {
    const texts = await Promise.all(open.map(async path => (await request.get(path)).text()))
    const names = texts.flatMap(text => text.match(/[\w.-]+-[\w-]{8}\.js(?![\w.])/g) ?? [])
    const file = names.find(name => name.startsWith('mediaFrameWorker-'))
    if (file) return file
    open = [...new Set(names)].filter(name => !seen.has(name)).map((name) => { seen.add(name); return `/assets/${name}` })
  }
  throw new Error('no script of the web app names the frame worker')
}

// Loads the shipped worker into this one, arms a microphone line and hands it a frame every 20 ms. Keeps when each sealed frame came out.
const harness = (file: string) => `
  import '/assets/${file}'
  const now = () => performance.timeOrigin + performance.now()
  const sealed = []
  const line = new MessageChannel()
  const readable = new ReadableStream({ start(frames) {
    setInterval(() => frames.enqueue({ data: new Uint8Array(40).buffer }), 20)
  } })
  const writable = new WritableStream({ write(frame) { if (frame.data.byteLength > 40) sealed.push(now()) } })
  self.onrtctransform({ transformer: { readable, writable, options: { port: line.port2, direction: 'send', channelId: 'talk', senderId: 'anna', source: 0 } } })
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, false, ['encrypt', 'decrypt'])
  const { privateKey, publicKey } = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  // WebKit sometimes refuses to clone a key once (see postOrWarn in guard.ts).
  for (let left = 5; left > 0; left--) try {
    line.port1.postMessage({ type: 'key', epoch: 1, key: { key, signer: privateKey, verifiers: new Map([['anna', publicKey]]) } })
    break
  } catch (error) { if (left === 1) throw error }
  addEventListener('message', ({ data }) => { if (data === 'sealed?') postMessage({ sealed: sealed.splice(0) }) })
  postMessage('ready')
`

async function openWorker(page: Page) {
  const file = await workerFile(page.request)
  await page.route(`**${PLACE}*`, route => route.request().url().endsWith('.js')
    ? route.fulfill({ contentType: 'text/javascript', body: harness(file) })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>frame worker</title>' }))
  await page.goto(PLACE)
  await page.evaluate(async (url) => {
    const worker = new Worker(url, { type: 'module' })
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = () => { resolve() }
      worker.onerror = event => { reject(new Error(event.message)) }
    })
    Object.assign(window, { frameWorker: worker })
  }, `${PLACE}harness.js`)
}

/** Lets the page run, freeze or withdraw the permission, and tells when frames were sealed: ms from the start of the freeze. */
function freeze(page: Page, { permitMs, freezeMs, thenMs, withdraw = false }: { permitMs: number | null, freezeMs: number, thenMs: number, withdraw?: boolean }) {
  return page.evaluate(async ({ permitMs, freezeMs, thenMs, withdraw }) => {
    const worker = (window as unknown as { frameWorker: Worker }).frameWorker
    const now = () => performance.timeOrigin + performance.now()
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    const permit = () => { if (permitMs !== null) worker.postMessage({ type: 'send', forMs: permitMs }) }
    permit()
    const renewing = setInterval(permit, 200)
    const taken = () => new Promise<number[]>((resolve) => {
      worker.onmessage = (event: MessageEvent<{ sealed: number[] }>) => { resolve(event.data.sealed) }
      worker.postMessage('sealed?')
    })
    // On a busy machine the worker needs a while for its first frame: count from there.
    const before: number[] = []
    for (const end = now() + 10_000; permitMs !== null && before.length === 0 && now() < end; await wait(50)) before.push(...await taken())
    await wait(800)
    if (withdraw) clearInterval(renewing)
    const last = now()
    if (withdraw) worker.postMessage({ type: 'send', forMs: 0 })
    else permit()
    for (const end = now() + freezeMs; now() < end;);
    const thawed = now() - last
    await wait(thenMs)
    clearInterval(renewing)
    const sealed = [...before, ...await taken()]
    return { thawed, sealed: sealed.map(at => at - last) }
  }, { permitMs, freezeMs, thenMs, withdraw })
}

// One frame proves that it sends; how many there are depends on the machine. What counts is the 0 afterwards.
const within = (times: number[], from: number, to: number) => times.filter(at => at >= from && at < to).length

test.beforeEach(async ({ page }) => { await openWorker(page) })

test('a frozen page stops sending when its permission runs out, and goes on when it is back', async ({ page }) => {
  const { sealed, thawed } = await freeze(page, { permitMs: LEASE_MS, freezeMs: 4000, thenMs: 1000 })
  expect(within(sealed, -500, 0), 'before the freeze').toBeGreaterThan(0)
  expect(within(sealed, 500, LEASE_MS), 'while the permission lasts').toBeGreaterThan(0)
  // The worker's clock starts when it reads the permission, a moment after the page gave it.
  expect(within(sealed, LEASE_MS + 250, thawed), 'after it ran out').toBe(0)
  expect(within(sealed, thawed, Infinity), 'after the freeze').toBeGreaterThan(0)
})

test('a page that withdraws the permission stops at once', async ({ page }) => {
  const { sealed } = await freeze(page, { permitMs: LEASE_MS, freezeMs: 0, thenMs: 1000, withdraw: true })
  expect(within(sealed, -500, 0)).toBeGreaterThan(0)
  expect(within(sealed, 250, Infinity)).toBe(0)
})

test('a call that never got a permission sends nothing', async ({ page }) => {
  const { sealed } = await freeze(page, { permitMs: null, freezeMs: 0, thenMs: 1000 })
  expect(sealed).toEqual([])
})
