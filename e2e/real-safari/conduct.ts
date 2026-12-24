// One call of three: the browser under test (S), Chromium (C) and Firefox (F). Goes through what people do in a Talk and says
// after each step who really heard and saw whom.
//   node e2e/real-safari/conduct.ts <out> <safari|webkit|chromium> <server binary> [<step>,<step>...]
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { cpus, freemem, loadavg } from 'node:os'
import { join, resolve } from 'node:path'
import { openDriver, pause, type Driver, type Kind } from './drivers.ts'
import { openGate, type Reading } from './gate.ts'
import { heard, seen, tell } from './judge.ts'
import { TalkServer, type Account } from './server.ts'
import { writeVoice } from './voice.ts'

const [outArg, subject = 'safari', binary = '', only = ''] = process.argv.slice(2)
if (!outArg || !binary) throw new Error('usage: conduct.ts <out> <safari|webkit|chromium> <server binary> [<step>,...]')
const out = resolve(outArg)
mkdirSync(out, { recursive: true })
const URL_ = 'http://127.0.0.1:58080'
const TITLE = 'Safari call'
const start = Date.now()
const say = (text: string) => {
  const line = `${((Date.now() - start) / 1000).toFixed(1).padStart(6)} ${text}`
  console.log(line)
  appendFileSync(join(out, 'story.txt'), `${line}\n`)
}

const everything = new Map<string, Reading[]>()
const server = new TalkServer({ binary: resolve(binary), url: URL_, port: 58081, out, database: process.env['CALL_DATABASE'] ?? '', store: process.env['CALL_STORE'] ?? '' })
const facts = new Map<string, Record<string, unknown>>()
const gate = openGate(58080, 58081, (reading) => {
  const who = reading.who ?? '?'
  // The gate's clock for everybody.
  const line = { ...reading, t: Date.now() }
  let list = everything.get(who)
  if (!list) everything.set(who, list = [])
  list.push(line)
  appendFileSync(join(out, `${who}.jsonl`), `${JSON.stringify(line)}\n`)
  for (const note of reading.notes) if (who === 'S' || /error|no (camera|micro)/.test(note)) appendFileSync(join(out, 'story.txt'), `       ${who} says: ${note}\n`)
}, (found) => { facts.set(String(found['who']), found) })

const button = (name: string) => `//button[@aria-label="${name}" or normalize-space(.)="${name}"]`
const testId = (id: string) => `//*[@data-testid="${id}"]`
const CHANNEL = `//*[@data-channel-type="voice"][contains(., "${TITLE}")]`
const BANNER = '//button[contains(., "Click to turn the sound on")]'

class Member {
  readonly who: string
  readonly account: Account
  driver!: Driver
  constructor(who: string, account: Account) {
    this.who = who
    this.account = account
  }

  get readings() { return everything.get(this.who) ?? [] }
  get now() { return this.readings.at(-1) }

  /** Waits for a reading taken after now that is as wished. */
  async until(what: string, is: (now: Reading) => boolean, ms = 15_000): Promise<number> {
    const from = Date.now()
    while (Date.now() < from + ms) {
      const now = this.now
      if (now && now.t > from && is(now)) return Date.now() - from
      await pause(100)
    }
    throw new Error(`${this.who} ${what}: not within ${ms / 1000} s`)
  }

  async open(kind: Kind) {
    const voice = join(out, `${this.who}.wav`)
    writeVoice(voice, this.who.charCodeAt(0) % 7)
    this.driver = await openDriver(kind, voice, out)
    await this.driver.goto(`${URL_}/__plain?who=${this.who}`)
    for (const end = Date.now() + 30_000; !facts.has(this.who) && Date.now() < end;) await pause(200)
    say(`${this.who} = ${kind} ${this.driver.version}: ${JSON.stringify(facts.get(this.who) ?? 'the plain page said nothing')}`)
    const status = await this.driver.run(`return (await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify({ username: this.account.name, password: this.account.password }))} })).status`)
    if (status !== 200) throw new Error(`${this.who} sign in: ${String(status)}`)
    await this.driver.goto(`${URL_}/`)
    await this.until('signed in', now => now.me === this.account.id, 60_000)
  }

  async join() {
    await this.driver.click(CHANNEL, 30_000)
    const took = await this.until('in the Talk', now => !!now.talk && now.linked === true, 30_000)
    say(`${this.who} is connected ${took} ms after the click; sound blocked: ${this.now?.blocked}`)
  }

  leave() { return this.driver.click(button('Leave')) }
  async mute(on: boolean) {
    await this.driver.click(button(on ? 'Mute' : 'Unmute'))
    await this.until('mute', now => now.muted === on)
  }

  async camera(on: boolean) {
    if (this.now?.cam === on) return
    await this.driver.click(button(on ? 'Turn on camera' : 'Turn off camera'))
    await this.until(`camera ${on}`, now => now.cam === on)
  }

  async share(on: boolean) {
    await this.driver.click(testId('voice-panel-share'))
    if (on) await this.driver.click(testId('stream-modal-submit'), 2500).catch(() => undefined)
    await this.until(`share ${on}`, now => now.share === on)
  }

  watch() { return this.driver.click(testId('screen-card-action'), 20_000) }
  shot(name: string) { return this.driver.shot(join(out, `${this.who}-${name}.png`)).catch((error: unknown) => say(`no picture of ${this.who}: ${String(error).slice(0, 120)}`)) }
  /** Changes what the test script reads at the next load of the page. */
  set(key: string, value: string | null) { return this.driver.run(value === null ? `localStorage.removeItem('${key}')` : `localStorage.setItem('${key}', '${value}')`) }
  state() {
    const now = this.now
    if (!now) return `${this.who}: no reading`
    return `${this.who}: ${((Date.now() - now.t) / 1000).toFixed(1)} s ago, talk ${now.talk ? 'yes' : 'NO'}, ${now.conn?.join('/') || 'no connection'}, blocked ${now.blocked}, muted ${now.muted}, camera ${now.cam}, hidden ${now.hidden}, contexts ${now.contexts?.join('/')}, `
      + `still [${now.still?.map(nameOf).join(' ')}], played ${JSON.stringify(Object.fromEntries(Object.entries(now.played ?? {}).map(([id, s]) => [nameOf(id), s])))}, video ${now.videos?.map(line => `${line.codec.replace('video/', '')} ${line.width} f${line.frames}`).join(', ') || 'none'}`
      + `${now.toasts?.length ? `, says "${now.toasts.join('" "')}"` : ''}${now.unreadable?.length ? `, UNREADABLE ${now.unreadable.map(nameOf).join(' ')}` : ''}`
  }
}

const members: Member[] = []
const nameOf = (id: string): string => id.startsWith('screen:') ? `screen ${nameOf(id.slice(7))}` : members.find(member => member.account.id === id)?.who ?? id.slice(0, 8)
let [S, C, F] = [] as unknown as [Member, Member, Member]

const results: Record<string, unknown>[] = []
/** Lets time pass and says who heard and saw whom since `from`. `pictures`: whose cameras should be on. */
async function look(step: string, seconds: number, options: { from?: number, pictures?: Member[], stage?: Member[], screen?: Member } = {}) {
  await pause(seconds * 1000)
  const to = Date.now()
  const from = options.from ?? to - seconds * 1000
  const row = (kind: string, listener: Member, source: string, name: string) => {
    const verdict = (kind === 'sees' ? seen : heard)(listener.readings, source, from, to)
    results.push({ step, listener: listener.who, kind, name, source, from, to, ...verdict })
    say(`  ${step}: ${listener.who} ${kind} ${name}: ${tell(verdict)}`)
  }
  for (const listener of members) for (const speaker of members) if (speaker !== listener) row('hears', listener, speaker.account.id, speaker.who)
  for (const sender of options.pictures ?? []) for (const viewer of members) if (viewer !== sender) row('sees', viewer, sender.account.id, sender.who)
  for (const viewer of options.stage ?? []) {
    row('sees', viewer, 'stage', 'the screen')
    if (options.screen) row('hears', viewer, `screen:${options.screen.account.id}`, 'the screen')
  }
  for (const member of members) say(`    ${member.state()}`)
}

/** Whoever is out of the Talk at the start of a step is brought back by hand, and that is said. */
async function whole() {
  for (const member of members) {
    if (member.now?.talk && Date.now() - member.now.t < 5000) continue
    say(`! ${member.who} is not in the Talk: joins by hand`)
    await member.join().catch((error: unknown) => say(`! ${String(error).slice(0, 200)}`))
  }
}

/** Clicks the banner when there is one, as a member would, and looks again. */
async function unblock(step: string) {
  if (!S.now?.blocked) return
  await S.shot(`${step}-blocked`)
  await S.driver.click(BANNER, 5000).catch((error: unknown) => say(`! the banner: ${String(error).slice(0, 200)}`))
  await look(`${step}, after a click on the banner`, 8)
}

async function reload(step: string, seconds: number, options: { pictures?: Member[] } = {}) {
  const from = Date.now()
  await S.driver.reload()
  await look(step, seconds, { ...options, from })
  await S.shot(step)
  await unblock(step)
}

async function restart(step: string, downMs: number, seconds: number) {
  const from = Date.now()
  await server.stop()
  await pause(downMs)
  await server.start()
  say(`  the server was away for ${Date.now() - from} ms`)
  await look(step, seconds, { from })
}

const steps: Record<string, () => Promise<void>> = {
  async join() { await look('together', 20) },
  async camera() {
    for (const member of members) await member.camera(true)
    await pause(4000)
    await look('cameras', 20, { pictures: members })
    await S.shot('cameras')
    await S.camera(false)
    await C.camera(false)
    await look('S and C without camera', 6, { pictures: [F] })
  },
  async 'screen-chromium'() {
    await C.share(true)
    await Promise.all([S.watch(), F.watch()])
    await pause(4000)
    await look('Chromium shares', 20, { stage: [S, F], screen: C })
    await S.shot('screen')
    await C.share(false)
  },
  async 'screen-firefox'() {
    await F.share(true)
    await Promise.all([S.watch(), C.watch()])
    await pause(4000)
    await look('Firefox shares', 15, { stage: [S, C], screen: F })
    await F.share(false)
  },
  async 'screen-own'() {
    await S.share(true)
    await Promise.all([C.watch(), F.watch()])
    await pause(4000)
    await look('S shares', 15, { stage: [C, F] })
    await S.share(false)
  },
  async mute() {
    await S.mute(true)
    await pause(1000)
    await look('S muted (C and F must not hear S)', 8)
    await S.mute(false)
    await look('S unmuted', 10)
  },
  async reload() { await reload('reload', 35) },
  async 'reload-muted'() {
    await S.mute(true)
    await reload('reload while muted', 25)
    await S.mute(false)
    await look('unmuted after it', 10)
  },
  async 'reload-twice'() {
    const from = Date.now()
    await S.driver.reload()
    await pause(1000)
    await S.driver.reload()
    await look('two reloads', 45, { from })
    await unblock('reload-twice')
  },
  async 'reload-other'() {
    const from = Date.now()
    await C.driver.reload()
    await look('C reloads', 25, { from })
  },
  async background() {
    await S.driver.cover(true)
    await look('S in the background', 30)
    const from = Date.now()
    await C.driver.reload()
    await look('C reloads while S is in the background', 25, { from })
    await S.driver.cover(false)
    await look('S in front again', 8)
  },
  /** Which way of playing a new voice works in the background, with a microphone and without. */
  async 'hidden-lab'() {
    for (const listen of ['', ' listen']) {
      await S.driver.goto(`${URL_}/__lab${listen ? '?listen' : ''}`)
      await known(`lab front${listen}`, 20)
      await S.driver.cover(true)
      await known(`lab hidden${listen}`, 45)
      await S.driver.cover(false)
    }
    await S.driver.goto(`${URL_}/`)
    await S.until('the app again', now => now.me === S.account.id, 40_000)
  },
  /** A first join by a real click, and the question answered late. */
  async 'late-first-join'() {
    await S.set('__ask', 'late:60000')
    await S.leave()
    await pause(2000)
    await S.driver.reload()
    await S.until('the app again', now => now.me === S.account.id && !now.talk, 40_000)
    // The answer comes 60 s after the page loaded; the click some time before it.
    await pause(40_000)
    const from = Date.now()
    await S.driver.click(CHANNEL)
    await look('joined by a click, no answer yet', 15, { from })
    await pause(5000)
    await look('joined by a click, answered late', 15)
    await S.set('__ask', null)
  },
  async minimized() {
    await S.driver.minimize(true)
    await pause(4000)
    const from = Date.now()
    await C.driver.reload()
    await look('C reloads while the window of S is put away', 20, { from })
    await S.driver.minimize(false)
    await look('the window of S is back', 8)
  },
  async restart() { await restart('restart, 3 s', 2500, 45) },
  async 'restart-background'() {
    await S.driver.cover(true)
    await pause(3000)
    await restart('restart while S is in the background', 2500, 45)
    await S.driver.cover(false)
    await look('S in front again', 8)
  },
  async 'restart-long'() { await restart('restart, 35 s', 35_000, 50) },
  async 'late-permission'() {
    await S.set('__ask', 'late:8000')
    await reload('reload, the microphone question answered after 8 s', 30)
    await S.set('__ask', null)
  },
  /** How long after joining S has no keys, by how long the microphone question stood open. */
  async 'late-keys'() {
    for (const late of [0, 3000, 8000, 0, 3000, 8000, 15_000, 8000]) {
      await S.set('__ask', late ? `late:${late}` : null)
      const from = Date.now()
      await S.driver.reload()
      await pause(late + 22_000)
      const mine = S.readings.filter(reading => reading.t > from && (reading.load ?? 0) >= from - 1000)
      const at = (is: (reading: Reading) => boolean) => { const found = mine.find(is); return found ? `${((found.t - from) / 1000).toFixed(1)} s` : 'never' }
      const last = mine.at(-1)
      say(`  question open ${late / 1000} s: connected ${at(now => now.linked === true)}, keys ${at(now => now.epoch !== null && now.epoch !== undefined)} (epoch ${last?.epoch}), microphone ${at(now => now.mic !== null && now.mic !== undefined)}, `
        + `C hears S ${tell(heard(C.readings, S.account.id, from, Date.now()))}, F hears S ${tell(heard(F.readings, S.account.id, from, Date.now()))}, blocked ${last?.blocked}`)
    }
    await S.set('__ask', null)
  },
  /** The same, and six seconds after the answer the players are asked to play once more, without a click. */
  async 'late-retry'() {
    await S.set('__retry', '1')
    await S.set('__ask', 'late:8000')
    const from = Date.now()
    await S.driver.reload()
    await look('microphone after 8 s, players asked again at 14 s', 28, { from })
    await S.set('__ask', null)
    await S.set('__retry', null)
  },
  async 'no-microphone'() {
    await S.set('__ask', 'deny')
    await reload('reload, no microphone', 20)
    const from = Date.now()
    await C.driver.reload()
    await look('C reloads, S without microphone', 20, { from })
    await S.set('__ask', null)
    await reload('reload, microphone back', 20)
  },
  async rejoin() {
    await S.leave()
    await pause(3000)
    await S.join()
    await look('left and joined again', 15)
  },
  async defaults() {
    await S.set('__defaults', '1')
    for (const key of ['mnema_noise', 'mnema_echo', 'mnema_dtx']) await S.set(key, null)
    await reload('reload with the app\'s own sound settings', 30)
    await S.leave()
    await pause(3000)
    await S.join()
    await look('joined with the app\'s own sound settings', 20)
    await S.set('__defaults', null)
  },
  async 'screen-own-real'() {
    await S.set('__screen', 'real')
    await S.driver.reload()
    await S.until('back', now => !!now.talk && now.linked === true, 40_000)
    await unblock('screen-own-real')
    await steps['screen-own']?.().finally(() => S.set('__screen', null))
  },
  /** The laboratory in a Safari without its driver: another tab comes in front of it. */
  async 'plain-lab'() {
    await S.leave().catch(() => undefined)
    await S.driver.close()
    await pause(3000)
    for (const who of ['lab front', 'lab hidden']) facts.delete(who)
    spawnSync('open', ['-a', 'Safari', `${URL_}/__lab`])
    await pause(8000)
    say(`  the answer: ${allow()}`)
    await known('lab front', 20)
    spawnSync('screencapture', ['-x', join(out, 'plain-lab.png')], { timeout: 10_000 })
    spawnSync('open', ['-a', 'Safari', `${URL_}/favicon.svg`])
    await known('lab hidden', 45)
  },
  /** Safari without its driver, which switches off the rule that sound needs a click: the page goes into the Talk by itself. */
  async 'plain-safari'() {
    await S.leave().catch(() => undefined)
    await S.driver.close()
    await pause(3000)
    const P = new Member('P', plainAccount)
    members.splice(0, 1, P)
    const enter = Buffer.from(JSON.stringify({ username: plainAccount.name, password: plainAccount.password })).toString('base64')
    const photo = (name: string) => { spawnSync('screencapture', ['-x', join(out, `plain-${name}.png`)], { timeout: 10_000 }) }
    const from = Date.now()
    spawnSync('open', ['-a', 'Safari', `${URL_}/__plain?who=P&enter=${encodeURIComponent(enter)}`])
    await look('Safari without a driver, nobody answers the microphone question', 30, { from })
    say(`  P: ${JSON.stringify(facts.get('P') ?? 'the plain page said nothing')}`)
    photo('question')
    say(`  the answer: ${allow()}`)
    await look('after an attempt to answer it', 12)
    photo('answered')
    // The page loads itself again 45 s after it went in.
    await P.until('loaded again', now => now.t - (now.load ?? 0) < 4000 && now.t > from + 40_000, 60_000)
    await look('Safari without a driver, loaded again', 20)
    photo('reloaded')
    say(`  the answer: ${allow()}`)
    await look('loaded again and answered', 15)
    photo('reloaded-answered')
  },
}

/** Waits for what a page of the laboratory found out. */
async function known(who: string, seconds: number) {
  for (const end = Date.now() + seconds * 1000; !facts.has(who) && Date.now() < end;) await pause(300)
  say(`  ${JSON.stringify(facts.get(who) ?? `${who}: nothing`, null, 1)}`)
}

let plainAccount: Account
/** Presses Allow in Safari's question like a mouse does: its place in the picture of the machine (plain-question.png). */
function allow(): string {
  const script = 'ObjC.import("CoreGraphics"); const at = $.CGPointMake(960, 558); for (const kind of [5, 1, 2]) { $.CGEventPost(0, $.CGEventCreateMouseEvent($(), kind, at, 0)); delay(0.15) } "pressed"'
  const { stdout, stderr } = spawnSync('osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', timeout: 20_000 })
  return `${stdout}${stderr}`.trim().slice(0, 300) || 'no answer in time'
}

async function main() {
  await server.start()
  const health = (await server.request('GET', '/api/health')).json
  say(`server ${JSON.stringify(health)}, ${cpus().length} cores, ${cpus()[0]?.model}`)
  const accounts = await server.accounts(['owner', 'subject', 'fox', 'plain'])
  plainAccount = accounts[3] as Account
  await server.request('POST', '/api/admin/channels', { name: TITLE, type: 'voice' }, accounts[0]?.cookie)
  members.push(new Member('S', accounts[1] as Account), new Member('C', accounts[0] as Account), new Member('F', accounts[2] as Account))
  ;[S, C, F] = members as [Member, Member, Member]
  await S.open(subject as Kind)
  await C.open('chromium')
  await F.open('firefox')
  await C.join()
  await F.join()
  await S.join()
  for (const name of only ? only.split(',') : Object.keys(steps)) {
    say(`== ${name} (load ${loadavg()[0]?.toFixed(1)}, free ${Math.round(freemem() / 1e6)} MB)`)
    try {
      await whole()
      await steps[name]?.()
    } catch (error) {
      say(`! ${name} broke off: ${String(error).slice(0, 400)}`)
      results.push({ step: name, broke: String(error).slice(0, 400) })
      await S.shot(`broken-${name}`)
    }
    writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 1))
  }
}

let failed: unknown = null
await main().catch((error: unknown) => { failed = error; say(`BROKEN: ${String(error)}`) })
if (failed && S?.driver) await S.shot('end')
await Promise.all(members.map(member => member.driver?.close().catch(() => undefined)))
await server.stop()
gate.close()
process.exit(failed ? 2 : 0)
