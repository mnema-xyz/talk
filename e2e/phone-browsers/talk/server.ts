// The server under test as one process, with a PostgreSQL and an S3 store that run already (macOS build machines have no containers).
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pause } from './drivers.ts'

const secret = (bytes = 24) => randomBytes(bytes).toString('hex')
export interface Account { name: string, id: string, password: string, cookie: string }

export class TalkServer {
  readonly direct: string
  readonly url: string
  #process: ChildProcess | null = null
  #binary: string
  #log: string
  #env: Record<string, string>

  constructor(options: { binary: string, url: string, port: number, out: string, database: string, store: string, address: string }) {
    this.url = options.url
    this.direct = `http://127.0.0.1:${options.port}`
    this.#binary = options.binary
    this.#log = join(options.out, 'server.log')
    this.#env = {
      PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', APP_ENV: 'development', PORT: String(options.port), BIND_ADDR: '127.0.0.1', PUBLIC_URL: options.url, JWT_SECRET: secret(32),
      ADMIN_USERNAME: 'owner', ADMIN_INITIAL_PASSWORD: `call-${secret(8)}`, DATABASE_URL: options.database, S3_ENDPOINT: options.store,
      S3_BUCKET: 'mnema-safari', S3_ACCESS_KEY: `call${secret(4)}`, S3_SECRET_KEY: secret(), S3_FORCE_PATH_STYLE: 'true', LINK_PREVIEWS_ENABLED: 'false', UPDATE_CHECK_ENABLED: 'false', CLOCK_CHECK_ENABLED: 'false',
      WEBRTC_UDP_PORT_MIN: '50100', WEBRTC_UDP_PORT_MAX: '50150', WEBRTC_NAT_1TO1_IP: options.address, WEBRTC_BUILTIN_TURN: 'on', WEBRTC_BUILTIN_TURN_PORT: '53479',
    }
  }

  async start(): Promise<void> {
    const log = openSync(this.#log, 'a')
    this.#process = spawn(this.#binary, [], { stdio: ['ignore', log, log], env: this.#env })
    for (const end = Date.now() + 60_000; !(await fetch(`${this.direct}/api/health`, { signal: AbortSignal.timeout(2000) }).then(answer => answer.ok, () => false));) {
      if (Date.now() > end || this.#process.exitCode !== null) throw new Error(`the server did not start: ${readFileSync(this.#log, 'utf8').slice(-2000)}`)
      await pause(100)
    }
  }

  async stop(): Promise<void> {
    const running = this.#process
    if (!running || running.exitCode !== null) return
    const ended = new Promise((resolve) => { running.on('exit', resolve) })
    running.kill('SIGTERM')
    const force = setTimeout(() => running.kill('SIGKILL'), 10_000)
    await ended
    clearTimeout(force)
  }

  async request(method: string, path: string, body?: unknown, cookie = '') {
    const answer = await fetch(this.direct + path, { method, signal: AbortSignal.timeout(15_000), headers: {
      origin: this.url, ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const json = await answer.json().catch(() => ({})) as Record<string, unknown>
    if (answer.status >= 300) throw new Error(`${method} ${path}: HTTP ${answer.status} ${JSON.stringify(json).slice(0, 200)}`)
    return { json, cookie: answer.headers.getSetCookie().map(line => line.split(';')[0] as string).find(pair => pair.includes('session=')) ?? '' }
  }

  async accounts(names: string[]): Promise<Account[]> {
    const list: Account[] = []
    for (const [i, name] of names.entries()) {
      const password = i === 0 ? this.#env['ADMIN_INITIAL_PASSWORD'] as string : `call-${secret(8)}`
      const owner = list[0]?.cookie
      const { cookie } = owner === undefined
        ? await this.request('POST', '/api/auth/login', { username: name, password })
        : await this.request('POST', '/api/auth/register', { username: name, password, invite_code: (await this.request('POST', '/api/admin/invites', { max_uses: 1 }, owner)).json['code'] })
      const id = String((await this.request('GET', '/api/auth/me', undefined, cookie)).json['id'])
      // The welcome dialog and the owner's checklist would lie over the list of Talks.
      await this.request('PUT', '/api/onboarding/tips', { welcome_done: true }, cookie)
      if (i === 0) await this.request('PUT', '/api/admin/first-run', { hidden: true }, cookie)
      list.push({ name, id, password, cookie })
    }
    return list
  }
}
