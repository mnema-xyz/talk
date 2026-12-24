// The server under test as people run it: docker-compose.yml of this repository in a directory of its own, with a reverse proxy
// for HTTPS in front. Restarting it puts a new container in place of the old one, as an update does.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, copyFileSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, Math.max(0, ms)) })
const secret = (bytes = 24) => randomBytes(bytes).toString('hex')

export interface Account { name: string, id: string, password: string, cookie: string }

export abstract class Server {
  readonly url: string
  protected readonly direct: string
  protected readonly dir: string
  protected readonly out: string
  protected readonly env: Record<string, string> = {}
  #clients = 0

  constructor(options: { url: string, direct: string, dir: string, out: string }) {
    this.url = options.url
    this.direct = options.direct
    this.dir = options.dir
    this.out = options.out
  }

  /** `image`: an image for the compose file, a binary for a server without containers. */
  abstract start(image: string): Promise<void>
  /** Puts a server of `image` in place of the running one; resolves with when it was told to stop and when the new one answered. */
  abstract replace(image: string): Promise<{ down: number, up: number }>
  abstract stop(): Promise<void>
  /** Notes how the media port is reached now, for whoever has to find out why nobody gets through. */
  async facts(_label: string): Promise<void> { /* nothing to note without containers */ }
  /** Memory the server's processes hold (not the file cache) and processor seconds used since it started. */
  abstract usage(): { anon: number, cpu: number } | null

  async healthy(): Promise<boolean> {
    return fetch(`${this.direct}/api/health`, { signal: AbortSignal.timeout(2000) }).then(answer => answer.ok, () => false)
  }

  async version(): Promise<string> { return String((await this.request('GET', '/api/health')).json['version']) }

  async metrics(): Promise<void> {
    const answer = await fetch(`${this.direct}/api/metrics`, { headers: { authorization: `Bearer ${this.env['METRICS_TOKEN']}` }, signal: AbortSignal.timeout(3000) }).catch(() => null)
    if (!answer?.ok) return
    const values: Record<string, number> = {}
    for (const line of (await answer.text()).split('\n')) {
      const match = /^([a-z_]+(?:\{[^}]*\})?) ([0-9.e+-]+)$/.exec(line)
      if (match && !/http_request|bucket/.test(line)) values[match[1] as string] = Number(match[2])
    }
    appendFileSync(join(this.out, 'metrics.jsonl'), `${JSON.stringify({ t: Date.now(), values })}\n`)
  }

  async request(method: string, path: string, body?: unknown, cookie = '') {
    const answer = await fetch(this.direct + path, { method, signal: AbortSignal.timeout(15_000), headers: {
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
      const password = i === 0 ? this.env['ADMIN_INITIAL_PASSWORD'] as string : `call-${secret(8)}`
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

export class ComposeServer extends Server {
  #logs: ChildProcess | null = null
  #group = ''

  constructor(options: { url: string, address: string, dir: string, out: string, compose: string }) {
    super({ ...options, direct: 'http://127.0.0.1:8080' })
    copyFileSync(options.compose, join(options.dir, 'docker-compose.yml'))
    // A fixed address for the way in from the proxy, the only one whose word about the members' addresses the server takes.
    writeFileSync(join(options.dir, 'net.yml'), 'networks:\n  mnema-network:\n    ipam:\n      config:\n        - subnet: 172.30.77.0/24\n          gateway: 172.30.77.1\n')
    Object.assign(this.env, {
      APP_ENV: 'production', PUBLIC_URL: options.url, JWT_SECRET: secret(32), POSTGRES_PASSWORD: secret(), S3_ACCESS_KEY: `call${secret(4)}`, S3_SECRET_KEY: secret(),
      ADMIN_USERNAME: 'owner', ADMIN_INITIAL_PASSWORD: `call-${secret(8)}`, METRICS_TOKEN: secret(),
      TRUSTED_PROXY_CIDRS: '172.30.77.1/32', COMPOSE_FILE: 'docker-compose.yml:net.yml', UPDATE_CHECK_ENABLED: 'false', LINK_PREVIEWS_ENABLED: 'false', CLOCK_CHECK_ENABLED: 'false', PUSH_ENABLED: 'false',
      WEBRTC_NAT_1TO1_IP: options.address,
    })
  }

  #compose(...args: string[]) { return run('docker', ['compose', ...args], { cwd: this.dir, maxBuffer: 1 << 26 }) }

  async start(image: string): Promise<void> {
    writeFileSync(join(this.dir, '.env'), Object.entries({ ...this.env, MNEMA_IMAGE: image }).map(([key, value]) => `${key}=${value}\n`).join(''), { mode: 0o600 })
    await this.#compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '240').catch(async (error: unknown) => {
      const { stdout, stderr } = await run('docker', ['logs', '--tail', '20', 'mnema-talk']).catch(() => ({ stdout: '', stderr: '' }))
      throw new Error(`the server did not start: ${stdout}${stderr}`, { cause: error })
    })
    await this.#follow()
  }

  async replace(image: string): Promise<{ down: number, up: number }> {
    writeFileSync(join(this.dir, '.env'), Object.entries({ ...this.env, MNEMA_IMAGE: image }).map(([key, value]) => `${key}=${value}\n`).join(''), { mode: 0o600 })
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
    this.#logs = spawn('docker', ['logs', '-f', 'mnema-talk'], { stdio: ['ignore', openSync(join(this.out, 'server.log'), 'a'), openSync(join(this.out, 'server.log'), 'a')] })
    this.#logs.on('error', () => undefined)
    const { stdout } = await run('docker', ['inspect', '-f', '{{.Id}}', 'mnema-talk'])
    this.#group = `/sys/fs/cgroup/system.slice/docker-${stdout.trim()}.scope`
  }

  override async facts(label: string): Promise<void> {
    const look = async (program: string, ...args: string[]) => run(program, args, { timeout: 8000, maxBuffer: 1 << 24 }).then(({ stdout }) => stdout, (error: unknown) => String(error).slice(0, 300))
    const parts = await Promise.all([
      look('docker', 'exec', 'mnema-talk', 'sh', '-c', 'ip -o -4 addr; ip -4 route; cat /proc/net/udp'),
      look('docker', 'inspect', '-f', '{{json .NetworkSettings.Networks}}', 'mnema-talk'),
      look('sudo', 'sh', '-c', 'iptables -t nat -S | grep -E "50000|MASQ"; conntrack -L -p udp 2>/dev/null | grep 50000 | head -60'),
      look('sudo', 'sh', '-c', 'timeout 2 tcpdump -nni any -c 80 udp port 50000 2>&1'),
    ])
    appendFileSync(join(this.out, 'net.txt'), `\n##### ${new Date().toISOString()} ${label}\n${parts.join('\n--\n')}\n`)
  }

  usage(): { anon: number, cpu: number } | null {
    if (!existsSync(`${this.#group}/memory.stat`)) return null
    try {
      return {
        anon: Number(/^anon (\d+)/m.exec(readFileSync(`${this.#group}/memory.stat`, 'utf8'))?.[1] ?? 0),
        cpu: Number(/^usage_usec (\d+)/m.exec(readFileSync(`${this.#group}/cpu.stat`, 'utf8'))?.[1] ?? 0) / 1e6,
      }
    } catch { return null }
  }

  async stop() {
    this.#logs?.kill()
    await this.#compose('down', '-v').catch(() => undefined)
  }
}

/** The server as one process, for a machine without containers (macOS): needs PostgreSQL and SeaweedFS running (LONG_DATABASE, LONG_S3). */
export class LocalServer extends Server {
  #process: ChildProcess | null = null

  constructor(options: { dir: string, out: string }) {
    super({ ...options, url: 'http://127.0.0.1:58080', direct: 'http://127.0.0.1:58080' })
    Object.assign(this.env, {
      PATH: process.env['PATH'], HOME: process.env['HOME'], APP_ENV: 'development', PORT: '58080', BIND_ADDR: '127.0.0.1', PUBLIC_URL: this.url, JWT_SECRET: secret(32),
      ADMIN_USERNAME: 'owner', ADMIN_INITIAL_PASSWORD: `call-${secret(8)}`, METRICS_TOKEN: secret(), DATABASE_URL: process.env['LONG_DATABASE'], S3_ENDPOINT: process.env['LONG_S3'],
      S3_BUCKET: 'mnema-long', S3_ACCESS_KEY: `call${secret(4)}`, S3_SECRET_KEY: secret(), S3_FORCE_PATH_STYLE: 'true', LINK_PREVIEWS_ENABLED: 'false', UPDATE_CHECK_ENABLED: 'false', CLOCK_CHECK_ENABLED: 'false',
      WEBRTC_UDP_PORT_MIN: '50100', WEBRTC_UDP_PORT_MAX: '50150', WEBRTC_NAT_1TO1_IP: '127.0.0.1',
    })
  }

  async start(binary: string) {
    const log = openSync(join(this.out, 'server.log'), 'a')
    this.#process = spawn(binary, [], { stdio: ['ignore', log, log], env: this.env })
    for (const end = Date.now() + 60_000; !(await this.healthy());) {
      if (Date.now() > end || this.#process.exitCode !== null) throw new Error(`the server did not start: ${readFileSync(join(this.out, 'server.log'), 'utf8').slice(-2000)}`)
      await pause(100)
    }
  }

  async replace(binary: string) {
    const down = Date.now()
    await this.stop()
    await this.start(binary)
    return { down, up: Date.now() }
  }

  usage() {
    if (!this.#process?.pid) return null
    try {
      const [rss, time] = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(this.#process.pid)], { encoding: 'utf8' }).trim().split(/\s+/)
      return { anon: Number(rss) * 1024, cpu: (time ?? '').split(':').reduce((sum, part) => sum * 60 + Number(part), 0) }
    } catch { return null }
  }

  async stop() {
    const running = this.#process
    if (!running || running.exitCode !== null) return
    const ended = new Promise((resolve) => { running.on('exit', resolve) })
    running.kill('SIGTERM')
    const force = setTimeout(() => running.kill('SIGKILL'), 10_000)
    await ended
    clearTimeout(force)
  }
}
