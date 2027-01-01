import type { Page } from '@playwright/test'
import { expectCallConnected, leaveAndClose } from './helpers'
import { test, expect } from './fixtures'
import { openPeople, waitUntilHeard, type Person } from './reload-helpers'

// Diagnosis only; the workflow is green whatever this finds. Leg 1: the bare capture and audio graph of the Talk, without the app, reloaded many
// times; a silent one is tried in five ways. Leg 2: a member of a Talk reloads; the page's own warning counts the dead
// captures, "heard" tells whether opening the microphone again helped. Both legs together stay under 330 s.
const say = (what: string, row: unknown) => console.log(`[silent-probe] ${what} ${JSON.stringify(row)}`)
const LAB_ROUNDS = Number(process.env.PROBE_ROUNDS || 30)
const TALK_ROUNDS = Number(process.env.PROBE_TALK_ROUNDS || 10)

const lab = async ({ stopOnLeave, overlapFirst }: { stopOnLeave: boolean, overlapFirst: boolean }) => {
  const audio = { channelCount: 1, sampleRate: 48000, echoCancellation: true, noiseSuppression: false, autoGainControl: false }
  const opened: { stream: MediaStream, ctx: AudioContext }[] = []
  const graph = (stream: MediaStream) => {
    const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined)
    const source = ctx.createMediaStreamSource(stream)
    source.connect(ctx.createMediaStreamDestination())
    const raw = ctx.createAnalyser()
    raw.fftSize = 512
    source.connect(raw)
    opened.push({ stream, ctx })
    return { ctx, raw }
  }
  const peak = async ({ ctx, raw }: { ctx: AudioContext, raw: AnalyserNode }, ms: number) => {
    const buffer = new Float32Array(512), end = performance.now() + ms, from = ctx.currentTime
    let top = 0, first = -1
    while (performance.now() < end) {
      raw.getFloatTimeDomainData(buffer)
      for (const v of buffer) top = Math.max(top, Math.abs(v))
      if (top > 1e-5 && first < 0) first = Math.round(ms - (end - performance.now()))
      await new Promise(r => setTimeout(r, 25))
    }
    return { peak: Number(top.toFixed(3)), firstMs: first, state: ctx.state, moved: Number((ctx.currentTime - from).toFixed(2)) }
  }
  const drop = () => { for (const { stream, ctx } of opened) { stream.getTracks().forEach(t => t.stop()); void ctx.close().catch(() => undefined) } }
  if (stopOnLeave) addEventListener('pagehide', drop)
  const stream = await navigator.mediaDevices.getUserMedia({ audio })
  const track = stream.getAudioTracks()[0] as MediaStreamTrack
  const own = graph(stream)
  const first = await peak(own, 1200)
  const row: Record<string, unknown> = { first, muted: track.muted, enabled: track.enabled, ready: track.readyState, settings: track.getSettings() }
  if (first.peak > 1e-5) return { silent: false, ...row }
  row['later'] = await peak(own, 1500)
  row['newContextSameTrack'] = await peak(graph(stream), 1000)
  row['clone'] = await peak(graph(new MediaStream([track.clone()])), 1000)
  const again = async () => peak(graph(await navigator.mediaDevices.getUserMedia({ audio })), 1200)
  if (overlapFirst) {
    row['overlap'] = await again()
    row['originalAfterOverlap'] = await peak(own, 600)
  }
  drop()
  row['release'] = await again()
  return { silent: true, ...row }
}

let people: Person[] = []
test.afterEach(() => leaveAndClose(people.map(p => p.context)))

test('leg 1: the bare capture after a reload', async ({ browser }) => {
  test.setTimeout(130_000)
  const end = Date.now() + 100_000
  for (const stopOnLeave of [true, false]) {
    const context = await browser.newContext({ permissions: ['microphone'] })
    const page = await context.newPage()
    await page.goto('/api/health')
    let silent = 0, rounds = 0
    for (; rounds < LAB_ROUNDS && Date.now() < end - (stopOnLeave ? 50_000 : 0); rounds++) {
      const row = await Promise.race([page.evaluate(lab, { stopOnLeave, overlapFirst: rounds % 2 === 0 }), new Promise<{ silent: string }>(r => setTimeout(() => r({ silent: 'timeout' }), 20_000))]).catch((e: unknown) => ({ silent: String(e) }))
      if (row.silent !== false) silent++
      if (row.silent !== false || rounds < 2) say(`lab stop=${stopOnLeave} #${rounds}`, row)
      await page.reload()
    }
    say(`lab stop=${stopOnLeave} TOTAL`, { silent, rounds })
    await context.close()
  }
})

const joinLounge = async (page: Page) => {
  await page.locator('[data-channel-type="voice"]', { hasText: 'Lounge' }).click()
  await expectCallConnected(page, 20_000)
}

test('leg 2: a member of a Talk reloads', async ({ browser }) => {
  test.setTimeout(200_000)
  const start = Date.now()
  people = await openPeople(browser, 2, () => start)
  for (const { page } of people) { await page.reload(); await joinLounge(page) }
  say('talk before', await waitUntilHeard(people, 1, 30, Date.now()))
  const member = people[1]!
  let warned: number[] = [], refused: string[] = [], from = 0
  member.page.on('console', (m) => {
    if (m.text().includes('delivered nothing')) warned.push(Date.now() - from)
    if (m.text().includes('could not be opened again')) refused.push(m.text())
  })
  let dead = 0, healed = 0, rounds = 0
  for (; rounds < TALK_ROUNDS && Date.now() - start < 150_000; rounds++) {
    warned = []
    refused = []
    from = Date.now()
    await member.page.reload()
    const { seconds, heard } = await waitUntilHeard(people, 1, 25, from)
    if (warned.length) { dead++; if (seconds !== null) healed++ }
    say(`talk #${rounds}`, { heardAfterS: seconds, heard, deadCapturesAtMs: warned, refused })
  }
  say('talk TOTAL', { rounds, dead, healed })
  expect(rounds).toBeGreaterThan(0)
})
