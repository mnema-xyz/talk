// Makes the numbers of a run from its raw readings: who should have heard and seen whom, when they did not, and what happened
// around it. Reads files only, so a verdict can be made again from the readings of an old run.
//   node e2e/long-call/judge.ts <out>
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Line, Look, Picture } from './page.ts'

export const SLOT_MS = 500
/** Two readings further apart than this say nothing about the time between them. */
const BLIND_MS = 1700
/** Energy half a second must have to be a voice: Firefox's quiet test tone makes 4e-3, Chromium's voice 9e-2, the echo a browser makes up for a gap less than this. */
const SOUND = 2e-4
/** The shortest gap that counts. */
const SILENT_SLOTS = 2
const PICTURE_SLOTS = 5
/** An event explains what begins at most this long after it ended. */
const AFTER_MS = 3000
const BEFORE_MS = 1500

export type Reading = (Look & { took?: number }) | { t: number, nothing: string }
export interface Happening { id: number, who: string, what: string, from: number, to: number, failed?: string }
export interface Person { name: string, id: string, browser: string }
export interface Gap { kind: string, viewer: string, source: string, from: number, seconds: number, cause: string, near: 'own' | 'restart' | 'bystander' | 'none', after: number | null, how: string }
/** What a slot was: 1 heard or seen, 0 not, null nobody knows. */
export type Slot = 0 | 1 | null

const isLook = (reading: Reading | undefined): reading is Look & { took?: number } => reading !== undefined && !('nothing' in reading)

/** The growth of a counter of all lines of a speaker between two readings; a line that is new, or a new page, starts at zero. */
export function growth(before: Look | null, now: Look, speaker: string, counter: 'e' | 's' | 'pl' | 'pk'): number {
  let sum = 0
  for (const line of now.lines[speaker] ?? []) {
    const was: Line | undefined = before?.load === now.load ? before.lines[speaker]?.find(({ k }) => k === line.k) : undefined
    sum += Math.max(0, line[counter] - (was?.[counter] ?? 0))
  }
  return sum
}

/** Lays readings on slots of half a second: `judge` says what the time between two readings was. */
export function onSlots(readings: Reading[], from: number, count: number, judge: (before: Look | null, now: Look) => Slot): Slot[] {
  const slots: Slot[] = Array<Slot>(count).fill(null)
  for (let i = 1; i < readings.length; i++) {
    const [before, now] = [readings[i - 1] as Reading, readings[i] as Reading]
    const first = Math.max(0, Math.round((before.t - from) / SLOT_MS))
    const last = Math.min(count - 1, Math.round((now.t - from) / SLOT_MS) - 1)
    if (last < first || now.t - before.t > BLIND_MS) continue
    // A page that is loading plays nothing.
    const value = isLook(now) ? judge(isLook(before) ? before : null, now) : 0
    for (let slot = first; slot <= last; slot++) slots[slot] = value
  }
  return slots
}

/** Runs of at least `least` empty slots while something was expected; two runs with a single good slot between them are one. */
export function runsOf(slots: Slot[], expected: boolean[], least: number): { from: number, to: number }[] {
  const runs: { from: number, to: number }[] = []
  let open: { from: number, to: number } | null = null
  for (let i = 0; i <= slots.length; i++) {
    if (i < slots.length && expected[i] && slots[i] === 0) {
      if (open && i - open.to <= 2) open.to = i
      else {
        if (open) runs.push(open)
        open = { from: i, to: i }
      }
    } else if (open && (i === slots.length || !expected[i])) {
      runs.push(open)
      open = null
    }
  }
  return runs.filter(run => run.to - run.from + 1 >= least)
}

const DISTURBS = /^(restart|reload|rejoin|drop|leave|join|share)/

/** What happened around the beginning of a gap: to one of the two, to the server, or to somebody else. */
export function causeOf(gap: { from: number, to: number }, pair: string[], happenings: Happening[]): Pick<Gap, 'cause' | 'near' | 'after'> {
  const around = happenings.filter(one => DISTURBS.test(one.what) && one.from - BEFORE_MS <= gap.from && gap.from <= one.to + AFTER_MS)
  const pick = (near: Gap['near'], one: Happening | undefined) => one && { cause: `${one.who} ${one.what}`.trim(), near, after: Math.round((gap.to - one.to) / 100) / 10 }
  return pick('own', around.filter(one => pair.includes(one.who)).at(-1)) ?? pick('restart', around.find(one => one.what === 'restart')) ?? pick('bystander', around.at(-1)) ?? { cause: 'nothing', near: 'none', after: null }
}

/** Slots in which `name` wants something, from the orders that turn it on and off. */
export function wanted(happenings: Happening[], name: string, on: RegExp, off: RegExp, from: number, count: number, settle: 'click' | 'done' = 'click'): boolean[] {
  const slots = Array<boolean>(count).fill(false)
  const own = happenings.filter(one => one.who === name && !one.failed && (on.test(one.what) || off.test(one.what))).sort((a, b) => a.from - b.from)
  for (const [index, one] of own.entries()) {
    if (off.test(one.what)) continue
    const end = own.slice(index + 1).find(next => off.test(next.what))
    const first = Math.max(0, Math.ceil(((settle === 'done' ? one.to : one.from) - from) / SLOT_MS))
    const last = end ? Math.floor((end.from - from) / SLOT_MS) - 1 : count - 1
    for (let slot = first; slot <= Math.min(last, count - 1); slot++) slots[slot] = true
  }
  return slots
}
const both = (...lists: boolean[][]) => (lists[0] as boolean[]).map((_, i) => lists.every(list => list[i]))
const not = (list: boolean[]) => list.map(value => !value)

export const isBlack = (picture: Picture | null | undefined) => !picture || picture.w === 0 || (picture.l < 6 && picture.v < 3)

export interface Run { people: Person[], roles: Record<string, string>, readings: Map<string, Reading[]>, happenings: Happening[], from: number, to: number }

function lines(file: string): Record<string, unknown>[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').flatMap((line) => { try { return line ? [JSON.parse(line) as Record<string, unknown>] : [] } catch { return [] } })
}

export function load(out: string): Run {
  const run = JSON.parse(readFileSync(join(out, 'run.json'), 'utf8')) as { members: Person[], roles: Record<string, string> }
  const byId = new Map<number, Happening>()
  for (const line of lines(join(out, 'events.jsonl')) as unknown as Happening[]) byId.set(line.id, { ...byId.get(line.id), ...line })
  const all = [...byId.values()]
  const end = all.find(one => one.what === 'end')?.from ?? Math.max(...all.map(one => one.to ?? one.from))
  const happenings = all.map(one => ({ ...one, to: one.to ?? end }))
  return { people: run.members, roles: run.roles, happenings, to: end, from: happenings.find(one => one.what === 'start')?.from ?? 0,
    readings: new Map(run.members.map(({ name }) => [name, lines(join(out, `${name}.jsonl`)) as unknown as Reading[]])) }
}

export interface Pair { kind: string, viewer: string, source: string, wantedS: number, blindS: number, lostS: number, longestS: number }

export function judge(run: Run): { pairs: Pair[], gaps: Gap[], forbidden: { viewer: string, source: string, seconds: number }[], health: Record<string, { blind: number, starved: number, slow: number }> } {
  const count = Math.floor((run.to - run.from) / SLOT_MS)
  const want = (name: string, on: RegExp, off: RegExp, settle?: 'click' | 'done') => wanted(run.happenings, name, on, off, run.from, count, settle)
  const here = new Map(run.people.map(({ name }) => [name, want(name, /^join$/, /^leave$/)]))
  const pairs: Pair[] = []
  const gaps: Gap[] = []
  const forbidden: { viewer: string, source: string, seconds: number }[] = []
  const take = (kind: string, viewer: Person, source: Person, slots: Slot[], expected: boolean[], least: number, how: (at: number, end: number) => string) => {
    const runs = runsOf(slots, expected, least)
    const seconds = (one: { from: number, to: number }) => (one.to - one.from + 1) * SLOT_MS / 1000
    pairs.push({ kind, viewer: viewer.name, source: source.name, wantedS: expected.filter(Boolean).length / 2, blindS: slots.filter((slot, i) => expected[i] && slot === null).length / 2,
      lostS: runs.reduce((sum, one) => sum + seconds(one), 0), longestS: Math.max(0, ...runs.map(seconds)) })
    for (const one of runs) {
      const [from, to] = [run.from + one.from * SLOT_MS, run.from + (one.to + 1) * SLOT_MS]
      gaps.push({ kind, viewer: viewer.name, source: source.name, from: one.from * SLOT_MS / 1000, seconds: seconds(one), ...causeOf({ from, to }, [viewer.name, source.name], run.happenings), how: how(from, to) })
    }
  }
  /** Whether packets came although nothing was heard, and what both pages thought of themselves. */
  const soundWhy = (viewer: Person, speaker: string) => (from: number, to: number) => {
    const within = (run.readings.get(viewer.name) ?? []).filter(({ t }) => t >= from && t <= to)
    const looks = within.filter(isLook)
    const [first, last] = [looks[0], looks.at(-1)]
    const words = new Set<string>()
    if (looks.length < within.length / 2) words.add('page loading')
    if (first && last && first !== last) words.add(growth(first, last, speaker, 'pk') > 5 ? 'packets come but stay shut' : 'no packets')
    if (looks.some(look => !look.sock)) words.add('viewer offline')
    if (looks.some(look => look.conn.length > 0 && !look.conn.includes('connected'))) words.add('viewer media not connected')
    if (looks.some(look => look.unreadable.includes(speaker))) words.add('app says unreadable')
    if (looks.some(look => look.blocked)) words.add('playback blocked')
    if (looks.some(look => look.talk === null)) words.add('viewer not in the Talk')
    return [...words].join(', ')
  }
  for (const viewer of run.people) {
    const readings = run.readings.get(viewer.name) ?? []
    for (const source of run.people) {
      if (viewer === source) continue
      const together = both(here.get(viewer.name) as boolean[], here.get(source.name) as boolean[])
      const muted = want(source.name, /^mute$/, /^unmute$/)
      const mutedLonger = muted.map((value, i) => value || muted.slice(Math.max(0, i - 3), i).some(Boolean))
      const heard = onSlots(readings, run.from, count, (before, now) => (growth(before, now, source.id, 'e') > SOUND && !now.still.includes(source.id) ? 1 : 0))
      // WebKit's test microphone beeps once a second or less and the gate closes in between.
      take('sound', viewer, source, heard, both(together, not(mutedLonger)), source.browser === 'webkit' ? 6 : SILENT_SLOTS, soundWhy(viewer, source.id))
      // Who is muted must not be heard: also the proof that the reading can tell sound from silence.
      // Two seconds at the start and one slot at the end belong to the click: a reading that ends just after it lands in the slot before.
      const leaked = heard.filter((slot, i) => slot === 1 && muted[i] && muted[i + 1] && muted.slice(Math.max(0, i - 4), i).every(Boolean) && i > 4).length / 2
      if (leaked) forbidden.push({ viewer: viewer.name, source: source.name, seconds: leaked })

      const camera = want(source.name, /^camera on$/, /^camera off$/, 'done')
      if (camera.some(Boolean)) {
        // A tile that came into view gets three seconds for its first picture.
        const onScreen = onSlots(readings, run.from, count, (_, now) => (now.seen.includes(source.id) && !now.capped.includes(source.id) ? 1 : 0))
        const seen = onSlots(readings, run.from, count, (before, now) => {
          const picture = now.tiles[source.id]
          if (isBlack(picture)) return 0
          return picture?.h !== before?.tiles[source.id]?.h ? 1 : 0
        })
        take('camera', viewer, source, seen, both(together, camera, onScreen.map((slot, i) => slot === 1 && onScreen[i - 6] !== 0)), PICTURE_SLOTS, (from, to) => {
          const looks = readings.filter(({ t }) => t >= from && t <= to).filter(isLook)
          const share = (is: (look: Look) => boolean) => looks.filter(is).length / Math.max(1, looks.length)
          const words = []
          if (share(look => !look.tiles[source.id]) > 0.5) words.push('no picture in the tile')
          else if (share(look => isBlack(look.tiles[source.id])) > 0.5) words.push('black')
          else words.push('frozen')
          if (share(look => !look.cams.includes(source.id)) > 0.5) words.push('viewer not told of the camera')
          return words.join(', ')
        })
      }
      const shared = want(source.name, /^share on$/, /^share off$/, 'done')
      if (shared.some(Boolean)) {
        const watching = both(together, shared, want(viewer.name, /^watch$/, /^(leave|rejoin|reload.*)$/, 'done'))
        const seen = onSlots(readings, run.from, count, (before, now) => {
          const picture = now.stage?.source === source.id ? now.stage.picture : null
          return !isBlack(picture) && picture?.h !== before?.stage?.picture?.h ? 1 : 0
        })
        take('screen', viewer, source, seen, watching, PICTURE_SLOTS, (from, to) => {
          const looks = readings.filter(({ t }) => t >= from && t <= to).filter(isLook)
          if (looks.filter(look => look.stage?.source !== source.id).length > looks.length / 2) return 'not on the stage'
          return looks.filter(look => isBlack(look.stage?.picture)).length > looks.length / 2 ? 'black' : 'frozen'
        })
        const name = `screen:${source.id}`
        take('screen sound', viewer, source, onSlots(readings, run.from, count, (before, now) => (growth(before, now, name, 'e') > SOUND && !now.still.includes(name) ? 1 : 0)), watching, SILENT_SLOTS, soundWhy(viewer, name))
      }
    }
  }
  return { pairs, gaps: gaps.sort((a, b) => a.from - b.from), forbidden, health: health(run, count) }
}

/** How far the measurement itself can be trusted, per member. */
function health(run: Run, count: number) {
  return Object.fromEntries(run.people.map(({ name }) => {
    const readings = run.readings.get(name) ?? []
    let starved = 0
    let known = 0
    let slow = 0
    for (let i = 1; i < readings.length; i++) {
      const [before, now] = [readings[i - 1], readings[i]]
      if (!isLook(before) || !isLook(now) || before.load !== now.load || now.t < run.from || now.t > run.to) continue
      if ((now.took ?? 0) > 400) slow++
      // A line plays 48 samples a millisecond, whether anything arrives or not, unless the machine is too busy.
      const played = Object.keys(now.lines).filter(speaker => before.lines[speaker]?.some(({ k }) => now.lines[speaker]?.some(line => line.k === k))).map(speaker => growth(before, now, speaker, 'pl') / (48 * (now.t - before.t)))
      if (!played.length) continue
      known++
      if (played.sort((a, b) => a - b)[played.length >> 1] as number < 0.6) starved++
    }
    const blind = onSlots(readings, run.from, count, () => 1).filter(slot => slot === null).length / Math.max(1, count)
    return [name, { blind, starved: starved / Math.max(1, known), slow: slow / Math.max(1, known) }]
  }))
}

export interface Built { member: string, at: number, seconds: number, dead: string[] }
/** Every connection a page built and held for 25 s: from whom packets came without a single sample being played, although it was connected. */
export function connections(run: Run): Built[] {
  const names = new Map(run.people.map(({ id, name }) => [id, name]))
  const built: Built[] = []
  for (const { name } of run.people) {
    const groups = new Map<string, Look[]>()
    for (const look of (run.readings.get(name) ?? []).filter(isLook)) {
      if (look.talk && look.conn.at(-1) === 'connected') groups.set(`${look.load}/${look.made}`, [...groups.get(`${look.load}/${look.made}`) ?? [], look])
    }
    for (const looks of groups.values()) {
      const [first, last] = [looks[0] as Look, looks.at(-1) as Look]
      if (last.t - first.t < 25_000) continue
      const near = (ms: number) => looks.reduce((best, look) => (Math.abs(look.t - first.t - ms) < Math.abs(best.t - first.t - ms) ? look : best))
      const [a, b] = [near(15_000), near(24_000)]
      const dead = Object.keys(b.lines).filter(speaker => growth(a, b, speaker, 'pk') > 100 && growth(a, b, speaker, 'pl') === 0)
      built.push({ member: name, at: Math.round((first.t - run.from) / 1000), seconds: Math.round((last.t - first.t) / 1000), dead: dead.map(speaker => names.get(speaker) ?? 'screen') })
    }
  }
  return built
}

/** For calls of two: after each restart, how long until a page was out of the call that is over, and what it said. */
export function callsThatEnded(run: Run): { text: string, told: number, of: number } {
  const rows: string[] = []
  let told = 0
  for (const restart of run.happenings.filter(one => one.what === 'restart')) {
    for (const { name, browser } of run.people) {
      const looks = (run.readings.get(name) ?? []).filter(isLook)
      if (!looks.filter(look => look.t < restart.from).at(-1)?.talk) continue
      const after = looks.filter(look => look.t > restart.to && look.t < restart.to + 45_000)
      const out = after.find(look => look.talk === null)
      const words = [...new Set(after.flatMap(look => look.toasts))]
      if (out && words.includes('This Talk has ended.')) told++
      rows.push(`| ${name} | ${browser} | ${out ? ((out.t - restart.to) / 1000).toFixed(1) : 'still in it after 45 s'} | ${words.join(' / ') || 'nothing'} | ${out?.conn.length ?? after.at(-1)?.conn.join(' ') ?? ''} |`)
    }
  }
  return { text: ['| member | browser | out of the call after s | what the page said | connections left |', '|---|---|---|---|---|', ...rows].join('\n'), told, of: rows.length }
}

// --- The report ----------------------------------------------------------------

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
const percent = (share: number) => `${(share * 100).toFixed(1)} %`
const mib = (bytes: number) => Math.round(bytes / 1048576)
const plain = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>').replace(/\bmain-[\w-]+\.js/g, '<script>').replace(/\d+(\.\d+)?/g, '#').slice(0, 200)

function counted(texts: string[]): [string, number][] {
  const counts = new Map<string, number>()
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])
}

export function report(out: string): { text: string, green: boolean, result: ReturnType<typeof judge> } {
  const run = load(out)
  const result = judge(run)
  const head = JSON.parse(readFileSync(join(out, 'run.json'), 'utf8')) as Record<string, unknown>
  const text: string[] = [`# ${String(head['plan'])} / cast ${String(head['cast'])} / ${String(head['image'])}${head['image'] === head['imageAfter'] ? '' : ` then ${String(head['imageAfter'])}`}`,
    `roles ${JSON.stringify(run.roles)}; ${String(head['arch'])}, ${String(head['cores'])} cores ${String(head['cpu'])}; ${clock((run.to - run.from) / 1000)} long`, '']
  const table = (names: string[], rows: (string | number)[][]) => { text.push(`| ${names.join(' | ')} |`, `|${names.map(() => '---').join('|')}|`, ...rows.map(row => `| ${row.join(' | ')} |`), '') }

  const machine = lines(join(out, 'machine.jsonl')).filter(line => Number(line['t']) >= run.from && Number(line['t']) <= run.to)
  const busy = machine.map(line => Number(line['busy'])).sort((a, b) => a - b)
  text.push('## The measurement', `machine busy: median ${percent(busy[busy.length >> 1] ?? 0)}, 95th ${percent(busy[Math.floor(busy.length * 0.95)] ?? 0)}; steal max ${percent(Math.max(0, ...machine.map(line => Number(line['steal']))))}; least free memory ${mib(Math.min(...machine.map(line => Number(line['free']))))} MiB`, '')
  table(['member', 'browser', 'not read', 'starved', 'slow answers'], run.people.map(({ name, browser }) => [name, browser, percent(result.health[name]?.blind ?? 1), percent(result.health[name]?.starved ?? 1), percent(result.health[name]?.slow ?? 1)]))
  const failed = run.happenings.filter(one => one.failed)
  if (failed.length) text.push('Orders that failed:', ...failed.map(one => `- ${clock((one.from - run.from) / 1000)} ${one.who} ${one.what}: ${one.failed}`), '')

  for (const kind of ['sound', 'camera', 'screen', 'screen sound']) {
    const pairs = result.pairs.filter(pair => pair.kind === kind)
    if (!pairs.length) continue
    text.push(`## ${kind}: seconds lost in total (longest), row = who hears or sees, column = whom`)
    const sources = [...new Set(pairs.map(pair => pair.source))].sort()
    table(['', ...sources], run.people.map(({ name }) => [name, ...sources.map((source) => {
      const pair = pairs.find(one => one.viewer === name && one.source === source)
      return pair ? `${pair.lostS} (${pair.longestS})` : ''
    })]))
  }
  const built = connections(run)
  const stuck = built.filter(one => one.dead.length)
  text.push(`## Connections built: ${built.length}, connected but dead: ${stuck.length}`, ...stuck.map(one => `- ${clock(one.at)} ${one.member}: packets from ${one.dead.join(', ')} make no sound, for ${one.seconds} s`), '')
  const restarts = run.happenings.filter(one => one.what === 'restart')
  const thrown = run.happenings.filter(one => one.what === 'rejoin')
  if (restarts.length) table(['restart at', 'answered after s', 'thrown out'], restarts.map((one, i) => [clock((one.from - run.from) / 1000), (one.to - one.from) / 1000, thrown.filter(out => out.from > one.from && out.from < (restarts[i + 1]?.from ?? Infinity) && out.from < one.to + 75_000).map(out => out.who).join(' ')]))
  text.push('## Lost seconds by cause')
  const causes = new Map<string, Gap[]>()
  for (const gap of result.gaps) causes.set(`${gap.kind} | ${gap.near} | ${gap.cause}`, [...causes.get(`${gap.kind} | ${gap.near} | ${gap.cause}`) ?? [], gap])
  table(['kind', 'near', 'cause', 'gaps', 'total s', 'longest s', 'longest past its end s'], [...causes].sort((a, b) => a[0].localeCompare(b[0])).map(([key, gaps]) => [key, gaps.length, gaps.reduce((sum, gap) => sum + gap.seconds, 0), Math.max(...gaps.map(gap => gap.seconds)), Math.max(...gaps.map(gap => gap.after ?? 0))]))
  if (result.forbidden.length) text.push('Heard although muted:', ...result.forbidden.map(one => `- ${one.viewer} heard ${one.source} for ${one.seconds} s`), '')
  text.push('## Every gap')
  table(['at', 'kind', 'viewer', 'whom', 's', 'cause', 'past its end s', 'how'], result.gaps.map(gap => [clock(gap.from), gap.kind, gap.viewer, gap.source, gap.seconds, `${gap.near}: ${gap.cause}`, gap.after ?? '', gap.how]))

  text.push('## Memory and processor over time')
  const minute = (t: unknown) => Math.floor((Number(t) - run.from) / 60_000)
  const servers = machine.filter(line => line['server']).map(line => ({ minute: minute(line['t']), ...(line['server'] as { anon: number, cpu: number }) }))
  const perMinute = [...new Set(servers.map(one => one.minute))].map((at) => {
    const now = servers.filter(one => one.minute === at)
    const spent = (now.at(-1)?.cpu ?? 0) - (now[0]?.cpu ?? 0)
    return [at, mib(now.at(-1)?.anon ?? 0), spent >= 0 ? percent(spent / Math.max(1, now.length - 1)) : 'new']
  })
  table(['minute', 'server MiB', 'server processor'], perMinute)
  const memories = run.people.map(({ name }) => ({ name, rows: lines(join(out, `${name}.log.jsonl`)).filter(line => line['kind'] === 'memory' && Number(line['t']) >= run.from - 30_000) }))
  table(['minute', ...memories.map(({ name }) => `${name}: MiB / heap / nodes / listeners`)], [...Array(Math.ceil((run.to - run.from) / 60_000)).keys()].filter(at => at % 3 === 0 || at > (run.to - run.from) / 60_000 - 2).map(at => [at, ...memories.map(({ rows }) => {
    const row = rows.find(one => minute(one['t']) === at)
    return row ? `${mib(Number(row['rss']))} / ${row['JSHeapUsedSize'] === undefined ? '-' : mib(Number(row['JSHeapUsedSize']))} / ${Number(row['Nodes'] ?? 0)} / ${Number(row['JSEventListeners'] ?? 0)}` : ''
  })]))

  text.push('## Error lines')
  for (const { name } of run.people) {
    const own = lines(join(out, `${name}.log.jsonl`)).filter(line => /console|error|crash|http|failed/.test(String(line['kind'])))
    for (const [line, times] of counted(own.map(line => `${String(line['kind'])}: ${plain(String(line['text']))}`)).slice(0, 25)) text.push(`- ${name} ${times}x ${line}`)
  }
  const server = existsSync(join(out, 'server.log')) ? readFileSync(join(out, 'server.log'), 'utf8').split('\n').filter(line => /WARN|ERROR|level=(warn|error)|"level":"(WARN|ERROR)"|panic/i.test(line)) : []
  for (const [line, times] of counted(server.map(line => plain(line.replace(/^\S*\d\d:\d\d\S*\s*(\d\d:\d\d\S*\s)?/, '')))).slice(0, 40)) text.push(`- server ${times}x ${line}`)

  // The calm call: whole from the second minute to its proof, and the proof must show.
  const quiet = result.gaps.filter(gap => gap.from < 640 && gap.from + gap.seconds > 60)
  const readable = Object.values(result.health).every(one => one.blind < 0.05 && one.starved < 0.05)
  const relay = head['plan'] === 'calm'
  const proven = result.gaps.some(gap => gap.near === 'own' && gap.cause.includes('drop') && gap.seconds >= 6) && !result.forbidden.length
  const green = !relay || (!quiet.length && readable && proven)
  if (relay) text.push('', `Calm call: ${quiet.length} gaps, readable ${readable}, proof ${proven}`)
  return { text: text.join('\n'), green, result }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv[2] ?? ''
  if (!readdirSync(out).includes('run.json')) throw new Error(`no run in ${out}`)
  if (JSON.parse(readFileSync(join(out, 'run.json'), 'utf8')).plan === 'pairs') {
    const { text, told, of } = callsThatEnded(load(out))
    writeFileSync(join(out, 'report.md'), `${text}\n`)
    console.log(`told that the call ended: ${told} of ${of}`)
    process.exit(0)
  }
  const { text, green, result } = report(out)
  writeFileSync(join(out, 'report.md'), `${text}\n`)
  writeFileSync(join(out, 'result.json'), JSON.stringify(result))
  console.log(green ? 'the readings are complete' : 'the calm call was not whole or could not be read')
  process.exit(green ? 0 : 1)
}
