// Runs one call: sets up the server and eight members, each in a network of their own, and does what the plan says while every
// member's page is read twice a second. Everything lands in <out>; judge.ts makes the numbers of it.
//   node e2e/long-call/conduct.ts <out> <plan> <cast> <image> [<image after the restart>]
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus, freemem, loadavg, tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { planOf, type Step } from './plan.ts'
import { ComposeServer, LocalServer, pause, type Account } from './server.ts'
import { writeVoice } from './voice.ts'
import type { MemberConfig } from './member.ts'

const run = promisify(execFile)
const HERE = import.meta.dirname
const [outArg, planName = 'calm', cast = 'a', image = '', imageAfter = image] = process.argv.slice(2)
if (!outArg || !image) throw new Error('usage: conduct.ts <out> <plan> <cast> <image> [<image after the restart>]')
const out = resolve(outArg)
mkdirSync(out, { recursive: true })
const plan = planOf(planName, cast)
// Networks of their own and containers exist on Linux only.
const LINUX = process.platform === 'linux'
const GATE = '10.77.0.1'
const TITLE = 'Long call'
const write = (file: string, line: unknown) => { appendFileSync(join(out, file), `${JSON.stringify(line)}\n`) }
const say = (text: string) => { console.log(`${new Date().toISOString().slice(11, 19)} ${text}`) }

class Member {
  readonly name: string
  readonly id: string
  readonly browser: MemberConfig['browser']
  readonly address: string
  #process: ChildProcess
  #next = 1
  #open = new Map<number, (answer: { ok: boolean, result?: unknown, error?: string }) => void>()
  queue: Promise<unknown> = Promise.resolve()

  constructor(index: number, account: Account, url: string) {
    this.name = `m${index}`
    this.id = account.id
    this.browser = plan.browsers[index - 1] ?? 'chromium'
    this.address = `10.77.0.${10 + index}`
    const voice = join(out, `${this.name}.wav`)
    writeVoice(voice, index)
    const config: MemberConfig = { name: this.name, browser: this.browser, url, username: account.name, password: account.password, title: TITLE, out, voice }
    const { uid, gid } = userInfo()
    const keep = ['PATH', 'HOME', 'XDG_RUNTIME_DIR', 'PLAYWRIGHT_BROWSERS_PATH', 'LANG'].filter(key => process.env[key]).map(key => `${key}=${process.env[key]}`)
    const program = [process.execPath, join(HERE, 'member.ts'), JSON.stringify(config)] as const
    this.#process = LINUX ? spawn('sudo', ['ip', 'netns', 'exec', this.name, 'setpriv', `--reuid=${uid}`, `--regid=${gid}`, '--init-groups', 'env', '-i', ...keep,
      ...program], { stdio: ['pipe', 'pipe', 'inherit'] }) : spawn(program[0], program.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] })
    createInterface({ input: this.#process.stdout as NodeJS.ReadableStream }).on('line', (line) => {
      const answer = JSON.parse(line) as { id?: number, ok: boolean, result?: unknown, error?: string }
      if (answer.id === undefined) return
      this.#open.get(answer.id)?.(answer)
      this.#open.delete(answer.id)
    })
    this.#process.on('exit', () => { for (const settle of this.#open.values()) settle({ ok: false, error: 'the member process ended' }) })
  }

  async tell(order: string, ...args: unknown[]): Promise<unknown> {
    const id = this.#next++
    const answer = await new Promise<{ ok: boolean, result?: unknown, error?: string }>((settle) => {
      this.#open.set(id, settle)
      this.#process.stdin?.write(`${JSON.stringify({ id, order, args })}\n`)
    })
    if (!answer.ok) throw new Error(`${this.name} ${order}: ${answer.error}`)
    return answer.result
  }

  /** Cuts or restores the line of this member: 'silent' loses every packet, 'link' also takes the network away from the browser. */
  async line(up: boolean, way: 'silent' | 'link'): Promise<void> {
    if (way === 'link') await run('sudo', ['ip', 'link', 'set', `h-${this.name}`, up ? 'up' : 'down'])
    else await run('sudo', ['ip', 'link', 'set', `h-${this.name}`, ...(up ? ['master', 'br-call'] : ['nomaster'])])
  }
}

// --- The run -----------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), 'long-call-'))
const server = LINUX ? new ComposeServer({ url: 'https://talk.test:8443', address: GATE, dir, out, compose: resolve(HERE, '../../docker-compose.yml') }) : new LocalServer({ dir, out })
let events = 0
/** Notes when something that happens to the call began and when it was done. */
async function event(who: string, what: string, act: () => Promise<unknown>): Promise<unknown> {
  const id = ++events
  write('events.jsonl', { id, who, what, from: Date.now() })
  say(`${who || 'server'} ${what}`)
  try {
    const result = await act()
    write('events.jsonl', { id, who, what, to: Date.now(), result: result ?? null })
    return result
  } catch (error) {
    write('events.jsonl', { id, who, what, to: Date.now(), failed: String(error).slice(0, 400) })
    say(`FAILED ${who} ${what}: ${String(error).slice(0, 300)}`)
    return null
  }
}

function watchMachine() {
  const linux = existsSync('/proc/stat')
  const times = () => !linux ? [] : readFileSync('/proc/stat', 'utf8').split('\n')[0]?.split(/\s+/).slice(1).map(Number) ?? []
  let last = times()
  return setInterval(() => {
    const now = times()
    const spent = now.map((value, i) => value - (last[i] ?? 0))
    last = now
    if (!linux) {
      write('machine.jsonl', { t: Date.now(), busy: (loadavg()[0] ?? 0) / cpus().length, steal: 0, load: loadavg()[0], free: freemem(), server: server.usage() })
      return
    }
    const total = spent.slice(0, 8).reduce((a, b) => a + b, 0) || 1
    write('machine.jsonl', { t: Date.now(), busy: 1 - ((spent[3] ?? 0) + (spent[4] ?? 0)) / total, steal: (spent[7] ?? 0) / total, load: Number(readFileSync('/proc/loadavg', 'utf8').split(' ')[0]),
      free: Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0) * 1024, server: server.usage() })
  }, 1000)
}

const members: Member[] = []
const byName = (name: string) => members.find(member => member.name === name) as Member

/** Whoever comes into the call while a screen is shared clicks on it, as people do. */
let sharing = ''
async function watchShare(member: Member) {
  if (sharing && sharing !== member.name) await event(member.name, 'watch', () => member.tell('watch'))
}

/** Who is meant to be in the call, and with what: a member who is thrown out comes back like a person would, ten seconds later. */
const present = new Set<string>()
const cameras = new Set<string>()
const missing = new Map<string, number>()
let looking = false
async function bringBack(): Promise<void> {
  if (looking) return
  looking = true
  await Promise.all(members.filter(member => present.has(member.name)).map(async (member) => {
    const inside = await Promise.race([member.tell('inside').catch(() => 'unknown'), pause(3000).then(() => 'unknown')])
    if (inside !== null) return void missing.delete(member.name)
    const since = missing.get(member.name) ?? Date.now()
    missing.set(member.name, since)
    if (Date.now() - since < 10_000) return
    missing.delete(member.name)
    member.queue = member.queue.then(async () => {
      if (!present.has(member.name) || await member.tell('inside') !== null) return
      await event(member.name, 'rejoin', () => member.tell('join'))
      if (cameras.has(member.name)) await event(member.name, 'camera on', () => member.tell('camera', true))
      if (sharing === member.name) {
        await event(member.name, 'share on', () => member.tell('share', true))
        await Promise.all(members.filter(other => present.has(other.name)).map(watchShare))
      } else await watchShare(member)
    }).catch((error: unknown) => say(`rejoin: ${String(error).slice(0, 200)}`))
  }))
  looking = false
}

async function perform(step: Step): Promise<void> {
  if (step.do === 'restart') {
    await event('', 'restart', () => server.replace(imageAfter))
    await pause(5000)
    await server.facts('five seconds after a restart')
    return
  }
  const member = byName(step.who)
  if (step.do === 'mute') await event(step.who, step.on ? 'mute' : 'unmute', () => member.tell('mute', step.on))
  if (step.do === 'camera') cameras[step.on ? 'add' : 'delete'](step.who)
  if (step.do === 'camera') await event(step.who, step.on ? 'camera on' : 'camera off', () => member.tell('camera', step.on))
  if (step.do === 'share') {
    if (!step.on) sharing = ''
    await event(step.who, step.on ? 'share on' : 'share off', () => member.tell('share', step.on))
    if (step.on) {
      sharing = step.who
      await Promise.all(members.map(watchShare))
    }
  }
  if (step.do === 'reload') {
    await event(step.who, step.times > 1 ? `reload x${step.times}` : 'reload', async () => {
      for (let i = 0; i < step.times; i++) {
        if (i) await pause(2500)
        await member.tell('reload')
      }
      await member.tell('back')
    })
    await member.tell('unblock').catch(() => null)
    await watchShare(member)
  }
  if (step.do === 'leave') {
    present.delete(step.who)
    await event(step.who, 'leave', () => member.tell('leave'))
    await pause(step.forS * 1000)
    await event(step.who, 'join', () => member.tell('join'))
    present.add(step.who)
    await watchShare(member)
  }
  if (step.do === 'drop') await event(step.who, `drop ${step.forS} s ${step.way}`, async () => {
    await member.line(false, step.way)
    await pause(step.forS * 1000)
    await member.line(true, step.way)
  })
}

/** Four calls of two at once, five times, the server restarted in the middle of each. What the pages say then is in their readings. */
async function callsOfTwo(pairs: [string, string][], accounts: Account[]): Promise<void> {
  const cookie = (name: string) => accounts.find(account => account.id === byName(name).id)?.cookie ?? ''
  const conversations = await Promise.all(pairs.map(async ([one, other]) => String((await server.request('POST', '/api/dms', { user_ids: [byName(other).id] }, cookie(one))).json['id'])))
  await pause(3000)
  for (let round = 0; round < 5; round++) {
    await Promise.all(pairs.map(async (pair, i) => {
      const [caller, callee] = round % 2 ? [pair[1], pair[0]] : pair
      await event(caller, 'call', () => byName(caller).tell('call', conversations[i]))
      await event(callee, 'answer', () => byName(callee).tell('answer'))
    }))
    await pause(15_000)
    await event('', 'restart', () => server.replace(imageAfter))
    await pause(45_000)
    // Whoever still sits in a call that is over gets out by hand, for the next round.
    for (const member of members) if (await member.tell('inside').catch(() => null) !== null) await event(member.name, 'leave', () => member.tell('leave'))
    await pause(5000)
  }
}

async function main() {
  say(`starting ${image}`)
  await server.start(image)
  const accounts = await server.accounts(plan.browsers.length)
  const talk = String((await server.request('POST', '/api/admin/channels', { name: TITLE, type: 'voice' }, accounts[0]?.cookie)).json['id'])
  // m1 gets the lowest id, the member who lets others in.
  const [owner, ...rest] = accounts as [Account, ...Account[]]
  const order = [owner, ...rest].sort((a, b) => (a.id < b.id ? -1 : 1))
  for (const [index, account] of order.entries()) members.push(new Member(index + 1, account, server.url))
  // A network that lets nothing out but TCP: calls work only over the relay.
  if (plan.roles.relay) await run('sudo', ['iptables', '-t', 'raw', '-I', 'PREROUTING', '-s', byName(plan.roles.relay).address, '-p', 'udp', '-j', 'DROP'])
  write('run.json', { plan: planName, cast, roles: plan.roles, image, imageAfter, version: await server.version(), cores: cpus().length, cpu: cpus()[0]?.model, arch: process.arch, talk,
    members: members.map(({ name, id, browser, address }) => ({ name, id, browser, address, owner: id === owner.id })) })
  const machine = watchMachine()
  const metrics = setInterval(() => void server.metrics(), 15_000)
  // Two at a time: a machine that starts eight browsers at once is slow for a while.
  for (let i = 0; i < members.length; i += 2) {
    await Promise.all(members.slice(i, i + 2).map(async (member) => { write('browsers.jsonl', { name: member.name, ...(await member.tell('open') as object) }) }))
  }
  say('everybody is signed in')
  if (plan.pairs) {
    write('events.jsonl', { id: 0, who: '', what: 'start', from: Date.now(), to: Date.now() })
    await callsOfTwo(plan.pairs, accounts)
    clearInterval(metrics)
    clearInterval(machine)
    await Promise.all(members.map(member => Promise.race([member.tell('close').catch(() => null), pause(20_000)])))
    return
  }
  // The tiles stand in the order of joining: whoever has a camera comes first and stays on everybody's screen.
  const first = [plan.roles.still, plan.roles.camera, plan.roles.sharer]
  const joining = [...members].sort((a, b) => (first.indexOf(a.name) + 9) % 9 - (first.indexOf(b.name) + 9) % 9)
  for (const member of joining) {
    present.add(member.name)
    await event(member.name, 'join', () => member.tell('join'))
    await pause(3000)
  }
  await pause(25_000)
  const start = Date.now()
  write('events.jsonl', { id: 0, who: '', what: 'start', from: start, to: start })
  say('the clock starts')
  await server.facts('start')
  // A machine that is busy with something else, as with a game: so many cores are taken all the time.
  const burners = Array.from({ length: Number(process.env['LONG_BURN'] ?? 0) }, () => spawn('sh', ['-c', 'while :; do :; done'], { stdio: 'ignore' }))
  const watching = setInterval(() => void bringBack(), 5000)
  const steps = [...plan.steps].sort((a, b) => a.at - b.at)
  const running: Promise<unknown>[] = []
  for (const step of steps) {
    await pause(start + step.at * 1000 - Date.now())
    if (step.do === 'restart') {
      running.push(perform(step))
      continue
    }
    const member = byName(step.who)
    member.queue = member.queue.then(() => perform(step))
    running.push(member.queue)
  }
  await pause(start + (plan.seconds - 20) * 1000 - Date.now())
  await Promise.all(members.map(member => member.tell('shot', 'end').catch(() => null)))
  await pause(start + plan.seconds * 1000 - Date.now())
  await Promise.all(running)
  write('events.jsonl', { id: -1, who: '', what: 'end', from: Date.now(), to: Date.now() })
  for (const burner of burners) burner.kill('SIGKILL')
  clearInterval(watching)
  clearInterval(metrics)
  clearInterval(machine)
  await Promise.all(members.map(member => Promise.race([member.tell('close').catch(() => null), pause(20_000)])))
  await server.metrics()
}

let failed: unknown = null
await main().catch((error: unknown) => { failed = error })
// The log of the server is worth more than a clean end.
if (failed) say(`BROKEN: ${String(failed)}`)
await server.stop()
writeFileSync(join(out, 'finished.json'), JSON.stringify({ failed: failed ? String(failed) : null }))
process.exit(failed ? 2 : 0)
