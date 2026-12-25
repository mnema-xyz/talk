// Two ways to steer a browser, with the same few moves: Playwright for the browsers it ships, and Safari's own driver
// (safaridriver, the WebDriver protocol) for the Safari that is installed on the machine.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, firefox, webkit, type Browser, type Page } from '@playwright/test'

export const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, Math.max(0, ms)) })
export type Kind = 'safari' | 'webkit' | 'chromium' | 'firefox'

export interface Driver {
  readonly version: string
  goto(url: string): Promise<void>
  reload(): Promise<void>
  /** Clicks the first visible element the XPath names, as a mouse does. */
  click(xpath: string, ms?: number): Promise<void>
  /** Runs the body of an async function in the page. Never between a reload and the reading that counts: it may pass for a click. */
  run(body: string): Promise<unknown>
  /** Opens another tab in front of the page, or takes it away again. */
  cover(on: boolean): Promise<void>
  /** Puts the window away, or brings it back. */
  minimize(on: boolean): Promise<void>
  shot(file: string): Promise<void>
  close(): Promise<void>
}

class Playwright implements Driver {
  readonly version: string
  #browser: Browser
  #page: Page
  #other: Page | null = null
  constructor(browser: Browser, page: Page) {
    this.#browser = browser
    this.#page = page
    this.version = browser.version()
  }

  static async open(kind: Kind, voice: string): Promise<Driver> {
    const start = () => {
      if (kind === 'webkit') return webkit.launch()
      if (kind === 'firefox') return firefox.launch({ firefoxUserPrefs: {
        'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true, 'media.volume_scale': '0.0', 'media.navigator.audio.fake_frequency': 440,
        'media.peerconnection.ice.obfuscate_host_addresses': false, 'media.peerconnection.ice.loopback': true,
      } })
      return chromium.launch({ args: ['--mute-audio', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream=fps=7', `--use-file-for-fake-audio-capture=${voice}`, '--force-webrtc-ip-handling-policy=default_public_and_private_interfaces'] })
    }
    const browser = await start()
    const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block', viewport: { width: 1200, height: 700 }, ...(kind === 'firefox' ? {} : { permissions: ['microphone', 'camera'] }) })
    return new Playwright(browser, await context.newPage())
  }

  async goto(url: string) { await this.#page.goto(url, { waitUntil: 'commit', timeout: 60_000 }) }
  async reload() { await this.#page.reload({ waitUntil: 'commit', timeout: 60_000 }) }
  async click(xpath: string, ms = 15_000) { await this.#page.locator(`xpath=${xpath}`).filter({ visible: true }).first().click({ timeout: ms }) }
  run(body: string) { return this.#page.evaluate(`(async () => { ${body} })()`) }
  async cover(on: boolean) {
    if (on) {
      this.#other = await this.#page.context().newPage()
      await this.#other.bringToFront()
    } else {
      await this.#other?.close()
      await this.#page.bringToFront()
    }
  }

  async minimize() { /* a headless browser has no window */ }
  async shot(file: string) { await this.#page.screenshot({ path: file, timeout: 15_000 }) }
  async close() { await Promise.race([this.#browser.close(), pause(10_000)]) }
}

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf'

class Safari implements Driver {
  readonly version: string
  #process: ChildProcess
  #base: string
  #own = ''
  #other = ''
  constructor(program: ChildProcess, base: string, version: string) {
    this.#process = program
    this.#base = base
    this.version = version
  }

  /** Safari's first start on a fresh machine takes longer than its driver waits: another try finds it ready. */
  static async open(out: string): Promise<Driver> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await Safari.#start()
      } catch (error) {
        console.log(`Safari, attempt ${attempt}: ${String(error).slice(0, 300)}`)
        spawnSync('screencapture', ['-x', join(out, `machine-${attempt}.png`)], { timeout: 10_000 })
        if (attempt === 5) throw error
        await pause(5000)
      }
    }
  }

  static async #start(): Promise<Driver> {
    const port = 4500 + Math.floor(Math.random() * 400)
    const program = spawn('safaridriver', ['-p', String(port)], { stdio: ['ignore', 'inherit', 'inherit'] })
    for (const end = Date.now() + 15_000; !(await fetch(`http://127.0.0.1:${port}/status`).then(answer => answer.ok, () => false));) {
      if (Date.now() > end) throw new Error('safaridriver does not answer')
      await pause(200)
    }
    // The microphone and camera are Safari's own test devices; the page is on plain http on this machine.
    const made = await call(`http://127.0.0.1:${port}`, 'POST', '/session', { capabilities: { alwaysMatch: { 'browserName': 'safari', 'webkit:WebRTC': { DisableInsecureMediaCapture: true, DisableICECandidateFiltering: false } } } }).catch((error: unknown) => { program.kill(); throw error }) as { sessionId: string, capabilities: Record<string, unknown> }
    console.log(`Safari: ${JSON.stringify(made.capabilities)}`)
    const safari = new Safari(program, `http://127.0.0.1:${port}/session/${made.sessionId}`, String(made.capabilities['browserVersion']))
    await safari.#ask('POST', '/timeouts', { script: 30_000, pageLoad: 60_000, implicit: 0 })
    await safari.#ask('POST', '/window/rect', { x: 0, y: 0, width: 1280, height: 860 }).catch(() => undefined)
    safari.#own = await safari.#ask('GET', '/window') as string
    return safari
  }

  #ask(method: string, path: string, body?: unknown) { return call(this.#base, method, path, body) }
  async goto(url: string) { await this.#ask('POST', '/url', { url }) }
  async reload() { await this.#ask('POST', '/refresh', {}) }
  async click(xpath: string, ms = 15_000) {
    let last: unknown = new Error('nothing visible')
    for (const end = Date.now() + ms; Date.now() < end; await pause(200)) {
      try {
        const found = await this.#ask('POST', '/elements', { using: 'xpath', value: xpath }) as Record<string, string>[]
        for (const each of found) {
          const id = each[ELEMENT] as string
          // Safari's driver does not know the question whether an element is displayed.
          const { width, height } = await this.#ask('GET', `/element/${id}/rect`) as { width: number, height: number }
          if (!width || !height) continue
          return void await this.#ask('POST', `/element/${id}/click`, {})
        }
      } catch (error) { last = error }
    }
    throw new Error(`click ${xpath}: ${String(last)}`)
  }

  run(body: string) {
    return this.#ask('POST', '/execute/async', { script: `const done = arguments[arguments.length - 1]; (async () => { ${body} })().then(done, error => done('failed: ' + error))`, args: [] })
  }

  async cover(on: boolean) {
    if (on) {
      this.#other = (await this.#ask('POST', '/window/new', { type: 'tab' }) as { handle: string }).handle
      await this.#ask('POST', '/window', { handle: this.#other })
      await this.#ask('POST', '/url', { url: 'about:blank' })
    } else {
      await this.#ask('DELETE', '/window')
      await this.#ask('POST', '/window', { handle: this.#own })
    }
  }

  async minimize(on: boolean) { await (on ? this.#ask('POST', '/window/minimize', {}) : this.#ask('POST', '/window/rect', { x: 0, y: 0, width: 1280, height: 860 })) }
  async shot(file: string) { writeFileSync(file, Buffer.from(await this.#ask('GET', '/screenshot') as string, 'base64')) }
  async close() {
    await Promise.race([call(this.#base, 'DELETE', '').catch(() => undefined), pause(10_000)])
    this.#process.kill()
  }
}

async function call(base: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const answer = await fetch(base + path, { method, signal: AbortSignal.timeout(70_000), ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  const { value } = await answer.json() as { value: unknown }
  if (!answer.ok) throw new Error(`${method} ${path}: ${JSON.stringify(value).slice(0, 300)}`)
  return value
}

export const openDriver = (kind: Kind, voice: string, out: string): Promise<Driver> => kind === 'safari' ? Safari.open(out) : Playwright.open(kind, voice)
