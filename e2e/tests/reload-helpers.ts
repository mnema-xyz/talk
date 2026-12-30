import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { BrowserContext, Page } from '@playwright/test'
import { apiFetch, observeFor, responseString } from './helpers'
import { expect } from './fixtures'

// Shared by reload-split.spec.ts and talk-together.spec.ts: members that are registered once per instance and found
// again by name, who hears whom, the messages of the media group as a browser sees them, and a way to run one member on another
// build of the web app than the server's own (the mixed versions of an update day).

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'cool_guy'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? ''
if (!ADMIN_PASSWORD) throw new Error('E2E_ADMIN_PASSWORD is required (run via e2e/run.sh)')
const PORT = new URL(process.env.E2E_BASE_URL || 'http://127.0.0.1:58080').port
const WINDOW_MS = 3000
const TYPES: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.html': 'text/html', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' }

export interface Person { name: string, page: Page, context: BrowserContext, id: string, trace: TraceLine[] }
export interface TraceLine { at: number, member: string, dir: 'sent' | 'recv', from?: string, kind: string }

// Accounts of a throwaway server (its port is unique per run); the password is no secret of anybody and not derived from one.
const passwordOf = (name: string) => `pw-${PORT}-${name}-reload-accounts`

/** Keeps every message about the media group that the page's sockets send or receive (attach before the first navigation). */
export function traceGroup(page: Page, member: string, sink: TraceLine[], t0: () => number) {
  page.on('websocket', (socket) => {
    const note = (dir: 'sent' | 'recv') => (frame: { payload: string | Buffer }) => {
      try {
        const { type = '', payload } = JSON.parse(String(frame.payload)) as { type?: string, payload?: { body?: { by?: string, user_id?: string } } }
        if (!type.startsWith('media_')) return
        const from = payload?.body?.by ?? payload?.body?.user_id
        sink.push({ at: Date.now() - t0(), member, dir, ...(from ? { from: from.slice(0, 8) } : {}), kind: type })
      } catch { /* not JSON */ }
    }
    socket.on('framesent', note('sent'))
    socket.on('framereceived', note('recv'))
  })
}

async function signIn(page: Page, username: string, password: string) {
  await page.goto('/')
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Benutzername').fill(username)
  await dialog.getByLabel('Passwort').fill(password)
  await dialog.getByRole('button', { name: 'Anmelden' }).click()
  await expect(dialog).toBeHidden()
}

/**
 * Serves the web app's scripts and styles of another build (a folder with its index.html and assets) in this context. The
 * document itself stays the server's: a page the test made up would count as coming from outside the machine, and the
 * browser would block its socket to loopback. The server's entry script and stylesheet (main-<hash>) are answered with
 * the other build's, and every file the other build has under /assets is taken from it; what it lacks comes from the server.
 */
export async function serveOtherBuild(context: BrowserContext, dist: string) {
  const entry = (extension: string) => {
    const name = /(?:src|href)="\/assets\/(main-[^"]+)"/g
    return [...readFileSync(join(dist, 'index.html'), 'utf8').matchAll(name)].map(match => match[1] as string).find(file => file.endsWith(extension))
  }
  const entries: Record<string, string | undefined> = { '.js': entry('.js'), '.css': entry('.css') }
  await context.route('**/assets/*', async (route) => {
    const name = decodeURIComponent(new URL(route.request().url()).pathname.slice('/assets/'.length))
    const extension = extname(name)
    const own = join(dist, 'assets', name)
    const file = existsSync(own) ? own : name.startsWith('main-') && entries[extension] ? join(dist, 'assets', entries[extension] as string) : null
    if (!file) return route.fallback()
    return route.fulfill({ body: readFileSync(file), contentType: TYPES[extname(file)] ?? 'application/octet-stream' })
  })
}

/** The Owner and `count - 1` members, each in a context of its own; `other` names the members that run the other build. */
export async function openPeople(browser: import('@playwright/test').Browser, count: number, t0: () => number, other: (index: number) => boolean = () => false): Promise<Person[]> {
  const dist = process.env.RELOAD_OTHER_DIST
  const people: Person[] = []
  let owner: Page | null = null
  const names = [ADMIN_USER, ...Array.from({ length: count - 1 }, (_, i) => `reload_${i + 1}_${PORT}`)]
  for (const [index, name] of names.entries()) {
    const context = await browser.newContext({ permissions: ['microphone', 'camera'] })
    await context.addInitScript(() => { try { localStorage.setItem('mnema_dtx', 'false') } catch { /* no storage in this frame */ } })
    if (other(index)) {
      if (!dist) throw new Error('RELOAD_OTHER_DIST names the other build of the web app')
      await serveOtherBuild(context, dist)
    }
    const page = await context.newPage()
    const trace: TraceLine[] = []
    traceGroup(page, name, trace, t0)
    await page.goto('/')
    if (name === ADMIN_USER) {
      await signIn(page, name, ADMIN_PASSWORD)
      owner = page
    } else {
      const password = passwordOf(name)
      let made = await apiFetch(page, 'POST', '/api/auth/login', { username: name, password })
      if (made.status !== 200) {
        const invite = await apiFetch(owner as Page, 'POST', '/api/admin/invites', { max_uses: 1 })
        made = await apiFetch(page, 'POST', '/api/auth/register', { username: name, password, invite_code: responseString(invite, 'code') })
        expect(made.status).toBe(201)
      }
      await page.reload()
    }
    const me = await apiFetch(page, 'GET', '/api/auth/me')
    people.push({ name, page, context, id: responseString(me, 'id'), trace })
  }
  return people
}

/** How many audio lines this page hears now: samples and energy grew between two readings 3 s apart. */
export async function linesHeard(page: Page): Promise<number> {
  const read = () => page.evaluate(async () => {
    const lines: Record<string, { energy: number, samples: number }> = {}
    for (const pc of window.__pcs) {
      if (pc.connectionState === 'closed') continue
      ;(await pc.getStats()).forEach((s) => {
        if (s.type !== 'inbound-rtp' || s.kind !== 'audio') return
        lines[`${s.id}/${s.ssrc}`] = { energy: s.totalAudioEnergy || 0, samples: s.totalSamplesReceived || 0 }
      })
    }
    return lines
  })
  const before = await read()
  await observeFor(page, WINDOW_MS)
  const after = await read()
  return Object.entries(after).filter(([key, now]) => {
    const was = before[key]
    return was !== undefined && now.samples > was.samples && now.energy - was.energy > 0.002
  }).length
}

const STALL_REPORT_TIMEOUT_MS = 10_000

/** Polls each page independently until every page hears `lines` lines or `limitS` passes; one stalled page never hides the others. */
export async function waitUntilHeard(people: Person[], lines: number, limitS: number, from: number): Promise<{ seconds: number | null, heard: Record<string, number> }> {
  const heard: Record<string, number> = Object.fromEntries(people.map(p => [p.name, -1]))
  const spans = new Map<Person, { from: number, to: number }>()
  // One moment lies in every page's last reading: a page that froze, or two that hear in turns, never pass on an old one.
  const together = () => spans.size === people.length
    && Math.max(...[...spans.values()].map(s => s.from)) < Math.min(...[...spans.values()].map(s => s.to))
  const deadline = from + limitS * 1000
  let done = false
  let solvedAt: number | null = null
  let stopWait: () => void = () => undefined
  const finished = new Promise<void>((resolve) => { stopWait = resolve })
  const timer = setTimeout(stopWait, Math.max(0, deadline - Date.now()))

  const pollOne = async (p: Person) => {
    while (!done && Date.now() < deadline) {
      const began = Date.now()
      const n = await linesHeard(p.page).catch(() => -1)
      if (done) return
      heard[p.name] = n
      spans.set(p, { from: began, to: Date.now() })
      if (together() && people.every(other => (heard[other.name] ?? -1) >= lines)) {
        done = true
        solvedAt = Date.now()
        stopWait()
        return
      }
    }
  }

  const tasks = people.map(pollOne)
  await finished
  done = true
  clearTimeout(timer)
  if (solvedAt !== null) {
    let settleTimer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise<void>((resolve) => { settleTimer = setTimeout(resolve, 5000) }),
    ])
    clearTimeout(settleTimer)
    return { seconds: Math.round((solvedAt - from) / 100) / 10, heard }
  }
  await reportSilence(people)
  return { seconds: null, heard }
}

/**
 * For the log of a run where somebody is not heard: whether a new audio context of that page runs at all, whether audio
 * packets still go out, and what its senders hold. It tells a stalled audio engine from a fault of the call.
 */
async function reportSilence(people: Person[]) {
  await Promise.all(people.map(async (p) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const probe = p.page.evaluate(async () => {
      const wait = (ms: number) => new Promise(done => setTimeout(done, ms))
      const open = () => window.__pcs.filter(pc => pc.connectionState !== 'closed')
      const packetsSent = async () => {
        let packets = 0
        for (const pc of open()) (await pc.getStats()).forEach((s) => { if (s.type === 'outbound-rtp' && s.kind === 'audio') packets += s.packetsSent || 0 })
        return packets
      }
      const fresh = new AudioContext()
      void fresh.resume().catch(() => undefined)
      await wait(1000)
      const time = fresh.currentTime, packets = await packetsSent()
      await wait(2000)
      const report = {
        freshContext: fresh.state,
        freshContextMoved: fresh.currentTime - time,
        audioPacketsSent: await packetsSent() - packets,
        senders: open().flatMap(pc => pc.getSenders().map(({ track }) => [track?.kind, track?.enabled, track?.muted, track?.readyState]))
      }
      void fresh.close()
      return report
    }).catch((error: unknown) => String(error))
    const timeout = new Promise<string>((resolve) => { timer = setTimeout(() => resolve('timed out'), STALL_REPORT_TIMEOUT_MS) })
    const found = await Promise.race([probe, timeout])
    clearTimeout(timer)
    console.log(`[stall] ${p.name} ${JSON.stringify(found)}`)
  }))
}

/** One JSON line per run in RELOAD_OUT, and for a run that did not heal the group's messages of every member in RELOAD_TRACE_DIR. */
/** `quick` is false for a run that did not heal or took over 20 s: those keep their trace. */
export function record(row: Record<string, unknown>, people: Person[], quick: boolean) {
  const out = process.env.RELOAD_OUT
  if (out) appendFileSync(out, `${JSON.stringify(row)}\n`)
  const dir = process.env.RELOAD_TRACE_DIR
  if (dir && !quick) {
    mkdirSync(dir, { recursive: true })
    const lines = people.flatMap(p => p.trace).sort((a, b) => a.at - b.at)
    writeFileSync(join(dir, `${row['scenario'] ?? 'run'}-${Date.now()}.json`), JSON.stringify({ row, ids: Object.fromEntries(people.map(p => [p.id.slice(0, 8), p.name])), messages: lines }, null, 1))
  }
}
