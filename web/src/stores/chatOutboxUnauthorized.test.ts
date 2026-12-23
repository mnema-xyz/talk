import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { watch } from 'vue'
import { useChatStore } from './chat'
import { useAuthStore } from './auth'
import { useServerFeaturesStore } from './serverFeatures'
import { channelFixture, messageFixture, userFixture, fixtureId } from '../test-fixtures.fixture'
import { required } from '../store-test-support.fixture'
import { beginDraftSession, clearAllDrafts, getDraft, setDraft } from '../chat/lib/drafts'

// A session ends while a message waits to be sent, and nobody says that it merely ran out: the
// answer is a 401 without the word "expired". What waits must survive that. The real API client
// runs here, against a server that is a fetch.

const ch = channelFixture({ id: fixtureId(2) })
const me = userFixture({ id: fixtureId(1), username: 'me', presence: 'online' })
const other = userFixture({ id: fixtureId(9), username: 'other', presence: 'online' })

class Socket {
  static latest: Socket | null = null
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  send = vi.fn<(data: string) => void>()
  close = vi.fn()
  constructor(public url: string) { Socket.latest = this }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

/** What the server knows: who is signed in, and what was posted by whom. */
const server = { online: true, account: null as string | null, says: null as string | null, posted: [] as string[] }

const refusal = () => json({ error: { code: 'UNAUTHORIZED', message: 'authentication required' } }, 401,
  server.says ? { 'Mnema-Session-State': server.says } : {})

function answer(url: string, init: RequestInit = {}): Response {
  const body = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, string> : {}
  if (url === '/api/auth/login') {
    const user = body['username'] === 'me' ? me : other
    server.account = user.id
    return json({ user })
  }
  if (!server.account) return refusal()
  if (url === '/api/auth/me') return json(server.account === me.id ? me : other)
  if (url === '/api/channels') return json({ categories: [], uncategorized: [ch] })
  if (url.endsWith('/messages') && init.method === 'POST') {
    server.posted.push(`${server.account === me.id ? 'me' : 'other'}: ${body['content']}`)
    return json(messageFixture({ id: fixtureId(100), channel_id: ch.id, user_id: server.account, content: body['content'] ?? '', nonce: body['nonce'] ?? '' }), 201)
  }
  return json([])
}

/** The headers of an answer that the released desktop app 1.4.6 hands to the page (FORWARDED_RESPONSE in its proxy): the session state is not among them. */
const DESKTOP_1_4_6 = new Set(['content-type', 'content-disposition', 'etag', 'last-modified', 'cache-control', 'content-range', 'accept-ranges', 'content-language', 'retry-after', 'x-request-id'])

function throughDesktop(response: Response): Response {
  const headers = [...response.headers].filter(([name]) => DESKTOP_1_4_6.has(name.toLowerCase()))
  return new Response(response.body, { status: response.status, headers })
}

const paths = [
  { name: 'a server that never says "expired"', says: null, deliver: (r: Response) => r },
  { name: 'the desktop app 1.4.6, whose proxy drops the word', says: 'expired', deliver: throughDesktop }
]

/** A freshly opened page: new stores, the same browser storage. The app knows what the server can do before it does anything else. */
function openPage() {
  setActivePinia(createPinia())
  useServerFeaturesStore().list = ['messages.nonce']
  useServerFeaturesStore().loaded = true
  return useAuthStore()
}

const waitingOnDisk = () => Object.keys(localStorage).filter(k => k.startsWith('mnema.outbox.')).map(k => JSON.parse(localStorage.getItem(k) ?? '{}').content as string)

/** The nonce of every try to post this text, refused and lost ones included. */
const noncesSent = (content: string) => vi.mocked(fetch).mock.calls
  .map(([, init]) => typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, string> : {})
  .filter(body => body['content'] === content)
  .map(body => body['nonce'])

beforeEach(() => {
  localStorage.clear()
  clearAllDrafts()
  vi.useFakeTimers()
  openPage()
  Object.assign(server, { online: true, account: me.id, says: null, posted: [] })
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('Notification', undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  Socket.latest = null
})
afterEach(() => {
  useChatStore().closeWebSocket()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function connect() {
  const chat = useChatStore()
  chat.activeChannel = { ...ch }
  chat.uncategorized = [ch]
  chat.initWebSocket()
  required(Socket.latest).onopen?.()
  return vi.advanceTimersByTimeAsync(1000)
}

/** Signed in, a draft typed and a message written while the connection is down. */
async function waitingMessage(path: typeof paths[number]) {
  server.says = path.says
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) =>
    server.online ? Promise.resolve(path.deliver(answer(url, init))) : Promise.reject(new TypeError('Failed to fetch'))))
  const auth = useAuthStore()
  auth.user = { ...me }
  beginDraftSession(me.id)
  await connect()
  setDraft(me.id, 'c:c1', { text: 'only typed', reply: null })
  server.online = false
  await useChatStore().sendMessage('written on the train', null, null, [], ch.id)
  expect(waitingOnDisk()).toEqual(['written on the train'])
  return auth
}

/** The app drops what the account had loaded as soon as nobody is signed in (App.vue). */
async function sessionEnds(auth: ReturnType<typeof useAuthStore>) {
  server.account = null
  server.online = true
  expect(await auth.checkAuth()).toBe(false)
  expect(auth.user).toBeNull()
  useChatStore().resetCommunityState()
}

describe.each(paths)('a waiting message when the session ends behind $name', path => {
  it('stays, and goes out once when the same account signs in again; the draft is gone', async () => {
    const auth = await waitingMessage(path)
    await sessionEnds(auth)
    expect(waitingOnDisk()).toEqual(['written on the train'])
    expect(server.posted).toEqual([])
    await auth.login('me', 'pw')
    expect(getDraft(me.id, 'c:c1')).toBeNull()
    await connect()
    await vi.advanceTimersByTimeAsync(60000)
    expect(server.posted).toEqual(['me: written on the train'])
    expect(waitingOnDisk()).toEqual([])
  })

  it('goes from disk, unsent, when another account signs in', async () => {
    const auth = await waitingMessage(path)
    await sessionEnds(auth)
    await auth.login('other', 'pw')
    expect(waitingOnDisk()).toEqual([])
    await connect()
    await vi.advanceTimersByTimeAsync(60000)
    expect(server.posted).toEqual([])
  })

  it('stays when the page is opened again without a session', async () => {
    const auth = await waitingMessage(path)
    await sessionEnds(auth)
    expect(await openPage().checkAuth()).toBe(false)
    expect(waitingOnDisk()).toEqual(['written on the train'])
  })

  it('stays when its own send is what finds out, and goes out once after a reload and a sign-in', async () => {
    const auth = await waitingMessage(path)
    server.account = null
    server.online = true
    await vi.advanceTimersByTimeAsync(6000) // the outbox tries again and meets the 401
    expect(auth.user).toBeNull()
    expect(waitingOnDisk()).toEqual(['written on the train'])
    await openPage().login('me', 'pw')
    await connect()
    await vi.advanceTimersByTimeAsync(60000)
    expect(server.posted).toEqual(['me: written on the train'])
    expect(waitingOnDisk()).toEqual([])
  })

  it('goes out once, before what is written after it, when its own send finds out and the account signs in again on the same page', async () => {
    const auth = await waitingMessage(path)
    // As in App.vue: the reset comes while the refusal is still on its way back to the outbox.
    const stop = watch(() => auth.isAuthenticated, signedIn => { if (!signedIn) useChatStore().resetCommunityState() })
    server.account = null
    server.online = true
    await vi.advanceTimersByTimeAsync(6000) // the outbox tries again and meets the 401
    stop()
    expect(auth.user).toBeNull()
    await auth.login('me', 'pw')
    await connect()
    await useChatStore().sendMessage('written after the sign-in', null, null, [], ch.id)
    expect(server.posted).toEqual([]) // for the page, the refused request may still be out
    await vi.advanceTimersByTimeAsync(60000)
    expect(server.posted).toEqual(['me: written on the train', 'me: written after the sign-in'])
    expect(new Set(noncesSent('written on the train')).size).toBe(1) // a repeat the server recognises
    expect(waitingOnDisk()).toEqual([])
  })
})
