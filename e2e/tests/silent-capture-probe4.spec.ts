import type { Browser } from '@playwright/test'
import { expectCallConnected, leaveAndClose, observeFor } from './helpers'
import { test } from './fixtures'
import { openPeople, type Person } from './reload-helpers'
import { energyIn, judge, REPAIR_MS, watchMicrophone, type Round } from './silent-capture-page'

// Diagnosis only; the workflow is green whatever this finds. In the probes before, every dead microphone had been asked
// for 226 to 358 ms after the old page went, and the machines without a dead one never asked before 480 ms. Is it the
// machine, or only the moment? Here the moment is set, on any machine: a member of a Talk with two people reloads again
// and again, and every other page gets a microphone that was asked for early. One line per reload, one TOTAL per kind of
// round, and a VERDICT.
const say = (what: string, row: unknown) => console.log(`[probe4] ${what} ${JSON.stringify(row)}`)
// The run has to end by itself before Playwright's own limit, or its TOTALs are lost.
const RUN_MS = 400_000
const DEADLINE = Math.min(Number(process.env.PROBE_DEADLINE_MS || Infinity), Date.now() + RUN_MS)
const deadBelowMs = process.env.PROBE_REHEARSAL_DEAD_MS ? Number(process.env.PROBE_REHEARSAL_DEAD_MS) : null
const left = () => DEADLINE - Date.now()
// A call goes on this long at least before the next reload, as in the probes before.
const ROUND_MS = 6000
const TURNS = Number(process.env.PROBE_TURNS || 6)

const REPAIR = 'repair'
const early = (ms: number): [string, Round] => [`early ${ms}`, { waitMs: 0, earlyMs: ms }]
const KINDS: [string, Round][] = [early(100), early(200), early(300), ['asked at 200, given at 1500', { waitMs: REPAIR_MS, earlyMs: 200 }]]
const repaired: [string, Round] = [REPAIR, { waitMs: REPAIR_MS, earlyMs: 0 }]
// Before every early page is a page with the repair, so all of them take over from the same kind of page.
const ORDER = KINDS.flatMap(kind => [kind, repaired])
/** Asked later than this it was not early any more, whatever the plan was. */
const EARLY_MS = 400

interface Row { kind: string, verdict: string, askedMs: number | null }
const rows: Row[] = []

let people: Person[] = []
test.afterEach(() => leaveAndClose(people.splice(0).map(p => p.context)))

async function seat(browser: Browser): Promise<[Person, Person]> {
  people = await openPeople(browser, 2, () => 0)
  const [owner, member] = people as [Person, Person]
  await member.context.addInitScript(watchMicrophone, { repairMs: REPAIR_MS, deadBelowMs })
  await member.page.reload()
  for (const { page } of [owner, member]) {
    await page.locator('[data-channel-type="voice"]', { hasText: 'Lounge' }).click()
    await expectCallConnected(page, 20_000)
  }
  say('first join', await member.page.evaluate(judge, { zerosMs: 2500, limitMs: 8000 }))
  await observeFor(member.page, 3000)
  return [owner, member]
}

async function turns([{ page: other }, { page }]: [Person, Person]) {
  for (let turn = 0; turn < TURNS; turn++) {
    for (const [kind, round] of ORDER) {
      if (left() < 16_000) return
      const began = Date.now()
      await page.evaluate((next) => { sessionStorage.setItem('probe_round', JSON.stringify(next)) }, round)
      await page.reload()
      const row = await page.evaluate(judge, { zerosMs: 2500, limitMs: 12_000 })
      rows.push({ kind, ...row })
      say(`#${rows.length} ${kind}`, { ...row, otherHears: await other.evaluate(energyIn, 1500) })
      await observeFor(page, Math.max(0, ROUND_MS - (Date.now() - began)))
    }
  }
}

function total(kind: string) {
  const mine = rows.filter(r => r.kind === kind)
  const asked = mine.map(r => r.askedMs ?? 0)
  const count = (verdict: string) => mine.filter(r => r.verdict === verdict).length
  say(`TOTAL ${kind}`, { rounds: mine.length, dead: count('dead'), alive: count('alive'), none: count('none'), askedMs: mine.length ? [Math.min(...asked), Math.max(...asked)] : [] })
}

function verdict() {
  const count = (list: Row[], verdict: string) => list.filter(r => r.verdict === verdict).length
  const repair = rows.filter(r => r.kind === REPAIR)
  const soon = rows.filter(r => r.kind.startsWith('early') && r.askedMs !== null && r.askedMs < EARLY_MS)
  const dead = count(soon, 'dead'), of = `early dead ${dead} of ${soon.length}, repair dead ${count(repair, 'dead')} of ${repair.length}`
  if (count(repair, 'dead')) return `repair does NOT hold (${of})`
  if (dead >= 3 && count(repair, 'alive') >= 6) return `window proven (${of})`
  if (!dead && count(soon, 'alive') >= 9) return `early is never dead: the guess is wrong, it is the machine (${of})`
  return `too little to say: run again (${of})`
}

test('reloads with a microphone asked for early, in turn with the repair', async ({ browser }) => {
  test.setTimeout(440_000)
  let error = ''
  try { await turns(await seat(browser)) } catch (e) { error = String(e).split('\n')[0]?.slice(0, 200) ?? '' }
  for (const [kind] of [...KINDS, repaired]) total(kind)
  say('VERDICT', error ? `${verdict()} (stopped early: ${error})` : verdict())
})
