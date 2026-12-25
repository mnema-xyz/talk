// A Talk on this machine with one other member (Chromium, C), for a phone (P) to come into. Writes the address the phone opens
// to <out>/enter.txt, and tells at the end who heard whom between two notes of the fingers.
//   node talk/call.ts <out> <server binary> <address of this machine as the phone sees it>
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { openDriver, pause } from './drivers.ts'
import { openGate, type Reading } from './gate.ts'
import { heard, tell } from './judge.ts'
import { TalkServer, type Account } from './server.ts'
import { writeVoice } from './voice.ts'

const [outArg = 'out', binary = '', address = '127.0.0.1'] = process.argv.slice(2)
const out = resolve(outArg)
mkdirSync(out, { recursive: true })
const HOST = 'http://127.0.0.1:58080'
const TITLE = 'Safari call'
const say = (text: string) => { const line = `${Date.now()} ${text}`; console.log(line); appendFileSync(join(out, 'story.txt'), `${line}\n`) }
const readings: Record<string, Reading[]> = { C: [], P: [] }
const facts = new Map<string, unknown>()
const server = new TalkServer({ binary: resolve(binary), url: HOST, port: 58081, out, database: process.env['CALL_DATABASE'] ?? '', store: process.env['CALL_STORE'] ?? '', address })
openGate(58080, 58081, (reading) => {
  const who = reading.who === 'P' ? 'P' : 'C'
  const line = { ...reading, t: Date.now() }
  readings[who]?.push(line)
  appendFileSync(join(out, `${who}.jsonl`), `${JSON.stringify(line)}\n`)
  for (const note of reading.notes) if (who === 'P') say(`P says: ${note}`)
}, (found) => { facts.set(String(found['who']), found); say(`plain page: ${JSON.stringify(found)}`) })

await server.start()
const accounts = await server.accounts(['owner', 'phone'])
await server.request('POST', '/api/admin/channels', { name: TITLE, type: 'voice' }, accounts[0]?.cookie)
const [c, p] = accounts as [Account, Account]
const voice = join(out, 'C.wav')
writeVoice(voice, 3)
const chromium = await openDriver('chromium', voice, out)
await chromium.goto(`${HOST}/__plain?who=C`)
for (let i = 0; i < 150 && !facts.has('C'); i++) await pause(200)
await chromium.run(`return (await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify({ username: c.name, password: c.password }))} })).status`)
await chromium.goto(`${HOST}/`)
await chromium.click(`//*[@data-channel-type="voice"][contains(., "${TITLE}")]`, 30_000)
await pause(4000)
say(`C in the Talk: ${readings['C']?.at(-1)?.linked === true}`)
const enter = Buffer.from(JSON.stringify({ username: p.name, password: p.password })).toString('base64')
writeFileSync(join(out, 'enter.txt'), `${HOST}/__plain?who=P&${process.env['ENTER'] ?? 'hand'}&enter=${encodeURIComponent(enter)}`)

/** When C saw P as muted, or not in the Talk, and what P's page said, in seconds after `from`. */
function marksOf(from: number, to: number): string {
  let was = ''
  const turns: string[] = []
  for (const reading of readings['C']?.filter(each => each.t >= from && each.t <= to && each.talk) ?? []) {
    const now = !reading.listed?.includes(p.id) ? 'not in the Talk' : reading.mutes?.includes(p.id) ? 'muted' : 'open'
    if (now !== was) turns.push(`${((reading.t - from) / 1000).toFixed(1)} s ${now}`)
    was = now
  }
  const said = new Set(readings['P']?.filter(each => each.t >= from && each.t <= to).flatMap(each => (each.toasts ?? []).map(text => `${each.hidden ? 'hidden' : 'in front'}: ${text}`)))
  return `C sees P: ${turns.join(', ')}; P's page said: ${JSON.stringify([...said])}`
}

async function end() {
  const marks = existsSync(join(out, 'fingers.txt')) ? readFileSync(join(out, 'fingers.txt'), 'utf8').trim().split('\n').map(line => /^(\d+) \S+ (.*)$/.exec(line)).filter(mark => mark !== null) : []
  for (const [i, mark] of marks.entries()) {
    const [from, to] = [Number(mark[1]), Number(marks[i + 1]?.[1] ?? Date.now())]
    if (to - from < 2500) continue
    const last = readings['P']?.filter(reading => reading.t <= to && reading.talk !== undefined).at(-1)
    say(`${mark[2]} (${Math.round((to - from) / 1000)} s): P hears C ${tell(heard(readings['P'] ?? [], c.id, from, to))}; C hears P ${tell(heard(readings['C'] ?? [], p.id, from, to))}; P last seen ${last ? ((to - last.t) / 1000).toFixed(1) : '-'} s before, talk ${last?.talk ? 'yes' : 'no'}, ${last?.conn?.join('/')}, blocked ${last?.blocked}, hidden ${last?.hidden}, contexts ${last?.contexts?.join('/')}, says ${JSON.stringify(last?.toasts ?? [])}`)
    say(`   ${marksOf(from, to)}`)
  }
  await chromium.close()
  await server.stop()
  process.exit(0)
}
process.on('SIGTERM', () => void end())
process.on('SIGINT', () => void end())
