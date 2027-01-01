/* eslint-disable no-restricted-syntax -- diagnosis only, never merged: it measures over real time on purpose */
import type { Browser, Page } from '@playwright/test'
import { expectCallConnected, leaveAndClose } from './helpers'
import { test } from './fixtures'
import { openPeople, type Person } from './reload-helpers'
import { bareCapture, judge, tryWays, watchMicrophone, type Options } from './silent-capture-page'

// Diagnosis only; the workflow is green whatever this finds. In the first probe the microphone of a member who reloads in
// a Talk was dead in 5 of 7 reloads, and never in 60 reloads of the bare capture. Here one thing differs per variant.
// Each person has a browser process of their own (fixtures.ts does that for WebKit), new for every variant.
// One line per reload, one TOTAL per variant. The jobs: "around" (what is different about the call), "inside" (what
// brings a dead one back, and the small example).
const say = (what: string, row: unknown) => console.log(`[probe2] ${what} ${JSON.stringify(row)}`)
const DEADLINE = Number(process.env.PROBE_DEADLINE_MS || Date.now() + 3_600_000)
const ROUNDS = Number(process.env.PROBE_ROUNDS || 8)
const forceDead = process.env.PROBE_FORCE_DEAD === '1'
const left = () => DEADLINE - Date.now()
// A call goes on this long at least before the next reload, as in the first probe.
const ROUND_MS = 6000

let people: Person[] = []
test.afterEach(() => leaveAndClose(people.splice(0).map(p => p.context)))

const join = async (page: Page) => {
  await page.locator('[data-channel-type="voice"]', { hasText: 'Lounge' }).click()
  await expectCallConnected(page, 20_000)
}

interface Variant { name: string, member?: Options, alone?: boolean, other?: Options, before?: (page: Page) => Promise<void>, leavePage?: boolean, rounds?: number, ways?: boolean }

// As many dead calls as this, each with another order, are enough.
const DEAD_ENOUGH = 6

/** Opens the people of this variant, in the Talk, with their microphones watched. Returns the member who reloads. */
async function seat(browser: Browser, v: Variant): Promise<Person> {
  people = await openPeople(browser, 2, () => 0)
  const [owner, member] = people as [Person, Person]
  await owner.context.addInitScript(watchMicrophone, v.other ?? {})
  await member.context.addInitScript(watchMicrophone, { refuseReopening: true, forceDead, ...v.member })
  for (const { page } of v.alone ? [member] : [owner, member]) { await page.reload(); await join(page) }
  await member.page.evaluate(judge, { zerosMs: 2500, limitMs: 8000 })
  return member
}

const count = (rows: { verdict: string }[]) => ({ rounds: rows.length, ...Object.fromEntries(['dead', 'alive', 'none'].map(v => [v, rows.filter(r => r.verdict === v).length])) })

async function talk(browser: Browser, v: Variant) {
  const rows: { verdict: string }[] = []
  const ways: Record<string, string[]> = {}
  let error = ''
  try {
    if (left() < 30_000) throw new Error('no time left')
    const member = await seat(browser, v)
    await member.page.waitForTimeout(3000)
    const tried = { dead: 0, alive: 0 }
    for (let i = 0; i < (v.rounds ?? ROUNDS) && tried.dead < DEAD_ENOUGH && left() > (v.ways ? 35_000 : 14_000); i++) {
      const began = Date.now()
      await v.before?.(member.page)
      if (v.leavePage) { await member.page.goto('about:blank'); await member.page.waitForTimeout(1500); await member.page.goto('/') } else await member.page.reload()
      const row = await member.page.evaluate(judge, { zerosMs: 2500, limitMs: 12_000 })
      rows.push(row)
      say(`${v.name} #${i}`, row)
      // The ways are tried in every dead call, and in two live ones to know that they can hear at all.
      if (v.ways && (row.verdict === 'dead' || row.verdict === 'alive' && tried.alive < 2)) {
        const verdict = row.verdict as 'dead' | 'alive'
        const { first, found } = await member.page.evaluate(tryWays, tried[verdict]++)
        say(`${v.name} #${i} ways, call ${verdict}`, { first, ...found })
        for (const [way, heard] of Object.entries(found)) (ways[`${verdict}:${way}`] ??= []).push(typeof heard === 'number' ? (heard > (way === 'aroundWebAudio' ? 1e-5 : 0.01) ? 'sound' : 'zeros') : 'error')
        // The ways have let everything go. One reload that is not counted brings back an ordinary call for the next round.
        await member.page.reload()
        const between = await member.page.evaluate(judge, { zerosMs: 2500, limitMs: 12_000 })
        say(`${v.name} #${i} not counted, after the ways`, { verdict: between.verdict })
        await member.page.waitForTimeout(3000)
      }
      await member.page.waitForTimeout(Math.max(0, ROUND_MS - (Date.now() - began)))
    }
  } catch (e) { error = String(e).split('\n')[0]?.slice(0, 200) ?? '' }
  say(`TOTAL ${v.name}`, { ...count(rows), ...(error ? { error } : {}) })
  for (const verdict of ['dead', 'alive']) {
    const sums = Object.entries(ways).filter(([key]) => key.startsWith(verdict)).map(([key, heard]) => [key.slice(verdict.length + 1), `${heard.filter(h => h === 'sound').length}/${heard.length}${heard.includes('error') ? ' (errors)' : ''}`])
    if (sums.length) say(`TOTAL ways that had sound, call ${verdict}`, Object.fromEntries(sums))
  }
}

async function bare(browser: Browser, name: string, { call = false, second = '' }: { call?: boolean, second?: '' | 'page' | 'browser' }) {
  const rows: { verdict: string }[] = []
  let error = ''
  const contexts = []
  try {
    if (left() < 20_000) throw new Error('no time left')
    const context = await browser.newContext({ permissions: ['microphone'] })
    contexts.push(context)
    const page = await context.newPage()
    await page.goto('/api/health')
    if (second) {
      const beside = second === 'page' ? context : await browser.newContext({ permissions: ['microphone'] })
      if (beside !== context) contexts.push(beside)
      const neighbour = await beside.newPage()
      await neighbour.goto('/api/health')
      say(`${name} neighbour`, await neighbour.evaluate(bareCapture, { call: true }))
      await page.bringToFront()
    }
    for (let i = 0; i < 12 && left() > 12_000; i++) {
      const row = await Promise.race([page.evaluate(bareCapture, { call }), page.waitForTimeout(8000).then(() => ({ verdict: 'none', why: 'timeout' }))])
      rows.push(row)
      if (i < 2 || row.verdict !== 'alive') say(`${name} #${i}`, row)
      await page.reload()
    }
  } catch (e) { error = String(e).split('\n')[0]?.slice(0, 200) ?? '' }
  say(`TOTAL ${name}`, { ...count(rows), ...(error ? { error } : {}) })
  for (const context of contexts) await context.close().catch(() => undefined)
}

const letGo = async (page: Page) => {
  await page.evaluate(() => { window.__mic.captures.forEach(s => s.getTracks().forEach(t => t.stop())) })
  await page.waitForTimeout(1000)
}

const AROUND: Variant[] = [
  { name: 'control' },
  { name: 'alone in the Talk', alone: true },
  { name: 'microphone let go 1 s before the reload', before: letGo },
  { name: 'new page asks 1.5 s later', member: { delayMs: 1500 } },
  { name: 'echo cancellation off', member: { echoOff: true } },
  { name: 'the other only listens', other: { listenOnly: true } },
]

test.describe('around', () => {
  for (const v of AROUND) test(v.name, async ({ browser }) => { test.setTimeout(150_000); await talk(browser, v) })
})

test.describe('inside', () => {
  test('ways', async ({ browser }) => { test.setTimeout(260_000); await talk(browser, { name: 'control', rounds: Number(process.env.PROBE_ROUNDS || 12), ways: true }) })
  test('bare capture with a call to itself', async ({ browser }) => { test.setTimeout(90_000); await bare(browser, 'bare, call to itself', { call: true }) })
  test('another page in between', async ({ browser }) => { test.setTimeout(150_000); await talk(browser, { name: 'goes to an empty page for 1.5 s, then comes back', leavePage: true }) })
  test('bare capture beside another browser', async ({ browser }) => { test.setTimeout(90_000); await bare(browser, 'bare, another browser captures and plays', { second: 'browser' }) })
  test('bare capture beside another page', async ({ browser }) => { test.setTimeout(90_000); await bare(browser, 'bare, second page of the same browser captures', { second: 'page' }) })
})
