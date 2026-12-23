import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { BrowserContext, Page } from '@playwright/test'
import { apiFetch, observeFor, responseString } from './helpers'
import { expect } from './fixtures'

// Shared by reload-split.spec.ts and talk-together.spec.ts: members that are registered once per instance and found
// again by name, who hears whom, the media handshakes as a browser sees them, and a way to run one member on another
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

/** The kind of a media_handshake wire (base64): heartbeat, capability, or the MLS message type in bytes 2 and 3. */
export function wireKind(wire: string): string {
  const bytes = Buffer.from(wire, 'base64')
  if (bytes[0] === 0x4d && bytes[1] === 0x48) return 'heartbeat'
  if (bytes[0] === 0x4d && bytes[1] === 0x43) return 'capability'
  const format = ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)
  return ({ 1: 'commit', 3: 'welcome', 5: 'key-package' } as Record<number, string>)[format] ?? `mls-${format}`
}

/** Keeps every media_handshake the page's sockets send or receive (attach before the first navigation). */
export function traceHandshakes(page: Page, member: string, sink: TraceLine[], t0: () => number) {
  page.on('websocket', (socket) => {
    const note = (dir: 'sent' | 'recv') => (frame: { payload: string | Buffer }) => {
      try {
        const message = JSON.parse(String(frame.payload)) as { type?: string, payload?: { wire?: string, user_id?: string } }
        if (message.type !== 'media_handshake' || !message.payload?.wire) return
        sink.push({ at: Date.now() - t0(), member, dir, ...(message.payload.user_id ? { from: message.payload.user_id.slice(0, 8) } : {}), kind: wireKind(message.payload.wire) })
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
    traceHandshakes(page, name, trace, t0)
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

/** Polls until every page hears `lines` lines or `limitS` passes; the seconds (or null) and what each heard last. */
export async function waitUntilHeard(people: Person[], lines: number, limitS: number, from: number): Promise<{ seconds: number | null, heard: Record<string, number> }> {
  const heard: Record<string, number> = {}
  while ((Date.now() - from) / 1000 < limitS) {
    const counts = await Promise.all(people.map(async p => [p.name, await linesHeard(p.page).catch(() => -1)] as const))
    for (const [name, n] of counts) heard[name] = n
    if (counts.every(([, n]) => n >= lines)) return { seconds: Math.round((Date.now() - from) / 100) / 10, heard }
  }
  return { seconds: null, heard }
}

/** One JSON line per run in RELOAD_OUT, and for a run that did not heal the handshakes of every member in RELOAD_TRACE_DIR. */
/** `quick` is false for a run that did not heal or took over 20 s: those keep their trace. */
export function record(row: Record<string, unknown>, people: Person[], quick: boolean) {
  const out = process.env.RELOAD_OUT
  if (out) appendFileSync(out, `${JSON.stringify(row)}\n`)
  const dir = process.env.RELOAD_TRACE_DIR
  if (dir && !quick) {
    mkdirSync(dir, { recursive: true })
    const lines = people.flatMap(p => p.trace).sort((a, b) => a.at - b.at)
    writeFileSync(join(dir, `${row['scenario'] ?? 'run'}-${Date.now()}.json`), JSON.stringify({ row, ids: Object.fromEntries(people.map(p => [p.id.slice(0, 8), p.name])), handshakes: lines }, null, 1))
  }
}
