// The server under test as people run it: docker-compose.yml of this repository in a directory of its own, with a reverse proxy
// for HTTPS in front. Restarting it puts a new container in place of the old one, as an update does.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, copyFileSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, Math.max(0, ms)) })
const secret = (bytes = 24) => randomBytes(bytes).toString('hex')
const DIRECT = 'http://127.0.0.1:8080'

export interface Account { name: string, id: string, password: string, cookie: string }

export class Server {
  readonly url: string
  readonly #dir: string
  readonly #out: string
  readonly #env: Record<string, string>
  #logs: ChildProcess | null = null
  #clients = 0
  #group = ''

  constructor(options: { url: string, address: string, dir: string, out: string, compose: string }) {
    this.url = options.url
    this.#dir = options.dir
    this.#out = options.out
    copyFileSync(options.compose, join(options.dir, 'docker-compose.yml'))
    // A fixed address for the way in from the proxy, the only one whose word about the members' addresses the server takes.
    writeFileSync(join(options.dir, 'net.yml'), 'networks:\n  mnema-network:\n    ipam:\n      config:\n        - subnet: 172.30.77.0/24\n          gateway: 172.30.77.1\n')
    this.#env = {
      APP_ENV: 'production', PUBLIC_URL: options.url, JWT_SECRET: secret(32), POSTGRES_PASSWORD: secret(), S3_ACCESS_KEY: `call${secret(4)}`, S3_SECRET_KEY: secret(),
      ADMIN_USERNAME: 'owner', ADMIN_INITIAL_PASSWORD: `call-${secret(8)}`, METRICS_TOKEN: secret(),
      TRUSTED_PROXY_CIDRS: '172.30.77.1/32', COMPOSE_FILE: 'docker-compose.yml:net.yml', UPDATE_CHECK_ENABLED: 'false', LINK_PREVIEWS_ENABLED: 'false', CLOCK_CHECK_ENABLED: 'false', PUSH_ENABLED: 'false',
      WEBRTC_NAT_1TO1_IP: options.address,
    }
  }

  #compose(...args: string[]) { return run('docker', ['compose', ...args], { cwd: this.#dir, maxBuffer: 1 << 26 }) }

  async start(image: string): Promise<void> {
    writeFileSync(join(this.#dir, '.env'), Object.entries({ ...this.#env, MNEMA_IMAGE: image }).map(([key, value]) => `${key}=${value}\n`).join(''), { mode: 0o600 })
    await this.#compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '240').catch(async (error: unknown) => {
      const { stdout, stderr } = await run('docker', ['logs', '--tail', '20', 'mnema-talk']).catch(() => ({ stdout: '', stderr: '' }))
      throw new Error(`the server did not start: ${stdout}${stderr}`, { cause: error })
    })
    await this.#follow()
  }

  /** Puts a new container of `image` in place of the running one; resolves with when it stopped answering and when it answered again. */
  async replace(image: string): Promise<{ down: number, up: number }> {
    writeFileSync(join(this.#dir, '.env'), Object.entries({ ...this.#env, MNEMA_IMAGE: image }).map(([key, value]) => `${key}=${value}\n`).join(''), { mode: 0o600 })
    const down = Date.now()
    await this.#compose('up', '-d', '--no-build', '--no-deps', '--force-recreate', 'app')
    await this.#follow()
    while (!(await this.healthy())) {
      if (Date.now() - down > 120_000) throw new Error('the server did not come back within 2 minutes')
      await pause(100)
    }
    return { down, up: Date.now() }
  }

  async #follow() {
    this.#logs = spawn('docker', ['logs', '-f', 'mnema-talk'], { stdio: ['ignore', openSync(join(this.#out, 'server.log'), 'a'), openSync(join(this.#out, 'server.log'), 'a')] })
    this.#logs.on('error', () => undefined)
    const { stdout } = await run('docker', ['inspect', '-f', '{{.Id}}', 'mnema-talk'])
    this.#group = `/sys/fs/cgroup/system.slice/docker-${stdout.trim()}.scope`
  }

  async healthy(): Promise<boolean> {
    return fetch(`${DIRECT}/api/health`, { signal: AbortSignal.timeout(2000) }).then(answer => answer.ok, () => false)
  }

  async version(): Promise<string> { return String((await this.request('GET', '/api/health')).json['version']) }

  /** Memory the server's processes hold (not the file cache) and processor seconds used by this container. */
  usage(): { anon: number, cpu: number } | null {
    if (!existsSync(`${this.#group}/memory.stat`)) return null
    try {
      return {
        anon: Number(/^anon (\d+)/m.exec(readFileSync(`${this.#group}/memory.stat`, 'utf8'))?.[1] ?? 0),
        cpu: Number(/^usage_usec (\d+)/m.exec(readFileSync(`${this.#group}/cpu.stat`, 'utf8'))?.[1] ?? 0) / 1e6,
      }
    } catch { return null }
  }

  async metrics(): Promise<void> {
    const answer = await fetch(`${DIRECT}/api/metrics`, { headers: { authorization: `Bearer ${this.#env['METRICS_TOKEN']}` }, signal: AbortSignal.timeout(3000) }).catch(() => null)
    if (!answer?.ok) return
    const values: Record<string, number> = {}
    for (const line of (await answer.text()).split('\n')) {
      const match = /^([a-z_]+(?:\{[^}]*\})?) ([0-9.e+-]+)$/.exec(line)
      if (match && !/http_request|bucket/.test(line)) values[match[1] as string] = Number(match[2])
    }
    appendFileSync(join(this.#out, 'metrics.jsonl'), `${JSON.stringify({ t: Date.now(), values })}\n`)
  }

  async request(method: string, path: string, body?: unknown, cookie = '') {
    const answer = await fetch(DIRECT + path, { method, signal: AbortSignal.timeout(15_000), headers: {
      origin: this.url,
      // The limits for signing up count per address, so each request names one of its own (the range for benchmarks).
      'x-forwarded-for': `198.18.0.${1 + this.#clients++ % 250}`, 'x-forwarded-proto': 'https',
      ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const json = await answer.json().catch(() => ({})) as Record<string, unknown>
    if (answer.status >= 300) throw new Error(`${method} ${path}: HTTP ${answer.status} ${JSON.stringify(json).slice(0, 200)}`)
    return { json, cookie: answer.headers.getSetCookie().map(line => line.split(';')[0] as string).find(pair => pair.includes('session=')) ?? '' }
  }

  async accounts(count: number): Promise<Account[]> {
    const list: Account[] = []
    for (let i = 0; i < count; i++) {
      const name = i === 0 ? 'owner' : `member${i + 1}`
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

  async stop() {
    this.#logs?.kill()
    await this.#compose('down', '-v').catch(() => undefined)
  }
}
