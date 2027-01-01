import type { Browser, Page } from '@playwright/test'
import { expectCallConnected, leaveAndClose, observeFor } from './helpers'
import { test } from './fixtures'
import { openPeople, type Person } from './reload-helpers'
import { judge, REPAIR_MS, watchMicrophone } from './silent-capture-page'

// Diagnosis only; the workflow is green whatever this finds. A member of a Talk with two people reloads again and again,
// in turn without the repair and with it, so that one Mac with the fault decides: without it often dead, with it never.
// Then shorter waits join the turn. One line per reload, one TOTAL per wait, and a VERDICT.
const say = (what: string, row: unknown) => console.log(`[probe3] ${what} ${JSON.stringify(row)}`)
const DEADLINE = Number(process.env.PROBE_DEADLINE_MS || Date.now() + 3_600_000)
const rehearsal = process.env.PROBE_REHEARSAL === '1'
const left = () => DEADLINE - Date.now()
// A call goes on this long at least before the next reload, as in the probes before.
const ROUND_MS = 6000
const TURNS = Number(process.env.PROBE_TURNS || 8)

const OFF = 0
const nameOf = (waitMs: number) => waitMs === OFF ? 'repair off' : waitMs === REPAIR_MS ? 'repair on' : `waits ${waitMs / 1000} s`

interface Row { waitMs: number, verdict: string, askedMs: number | null }
const rows: Row[] = []
const dead = (waitMs: number) => rows.filter(r => r.waitMs === waitMs && r.verdict === 'dead').length

let people: Person[] = []
test.afterEach(() => leaveAndClose(people.splice(0).map(p => p.context)))

async function seat(browser: Browser): Promise<Page> {
  people = await openPeople(browser, 2, () => 0)
  const [owner, member] = people as [Person, Person]
  await member.context.addInitScript(watchMicrophone, { repairMs: REPAIR_MS, rehearsal })
  await member.page.reload()
  for (const { page } of [owner, member]) {
    await page.locator('[data-channel-type="voice"]', { hasText: 'Lounge' }).click()
    await expectCallConnected(page, 20_000)
  }
  say('first join', await member.page.evaluate(judge, { zerosMs: 2500, limitMs: 8000 }))
  await observeFor(member.page, 3000)
  return member.page
}

async function turns(page: Page, waits: number[]) {
  for (let turn = 0; turn < TURNS; turn++) {
    for (const waitMs of waits) {
      if (left() < 16_000) return
      const began = Date.now()
      await page.evaluate((ms) => { sessionStorage.setItem('probe_wait', String(ms)) }, waitMs)
      await page.reload()
      const row = await page.evaluate(judge, { zerosMs: 2500, limitMs: 12_000 })
      rows.push({ waitMs, ...row })
      say(`#${rows.length} ${nameOf(waitMs)}`, row)
      await observeFor(page, Math.max(0, ROUND_MS - (Date.now() - began)))
    }
  }
}

function total(waitMs: number) {
  const mine = rows.filter(r => r.waitMs === waitMs)
  const asked = mine.map(r => r.askedMs ?? 0)
  const count = (verdict: string) => mine.filter(r => r.verdict === verdict).length
  say(`TOTAL ${nameOf(waitMs)}`, { rounds: mine.length, dead: count('dead'), alive: count('alive'), none: count('none'), askedMs: mine.length ? [Math.min(...asked), Math.max(...asked)] : [] })
}

function verdict() {
  if (!dead(OFF)) return 'this Mac does not have the fault, it says nothing about the repair: run again'
  if (dead(REPAIR_MS)) return 'the repair does NOT hold on this Mac'
  const on = rows.filter(r => r.waitMs === REPAIR_MS && r.verdict === 'alive').length
  return dead(OFF) < 3 || on < 6 ? 'the fault is here and the repair had sound, but these are few rounds: run again' : 'the fault is here, and the repair holds'
}

test('reloads in turn without the repair and with it', async ({ browser }) => {
  test.setTimeout(440_000)
  let error = ''
  try {
    const page = await seat(browser)
    await turns(page, [OFF, REPAIR_MS])
    // A Mac without the fault has nothing to say about the shorter waits either.
    if (dead(OFF)) await turns(page, [OFF, 700, REPAIR_MS, 1000])
  } catch (e) { error = String(e).split('\n')[0]?.slice(0, 200) ?? '' }
  for (const waitMs of [OFF, REPAIR_MS, 700, 1000]) total(waitMs)
  say('VERDICT', error ? `${verdict()} (stopped early: ${error})` : verdict())
})
