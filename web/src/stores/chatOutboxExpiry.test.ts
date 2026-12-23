import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatStore } from './chat'
import { useAuthStore } from './auth'
import { useServerFeaturesStore } from './serverFeatures'
import { channelFixture, messageFixture, userFixture, fixtureId } from '../test-fixtures.fixture'
import { required } from '../store-test-support.fixture'
import { ApiError, type ApiOptions } from '../shared/lib/api'
import { beginDraftSession, suspendDrafts } from '../chat/lib/drafts'
import { t } from '../i18n'

// What waits in the outbox when the session runs out is kept, but never sent by itself after the next sign-in.
const http = vi.hoisted(() => ({ handle: (_url: string, _opts?: ApiOptions): unknown => [] }))
vi.mock('../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../shared/lib/api')>()),
  api: vi.fn((url: string, options?: ApiOptions) => Promise.resolve(http.handle(url, options)))
}))
import { api } from '../shared/lib/api'

const ch = channelFixture({ id: fixtureId(2) })
const me = userFixture({ id: fixtureId(1), username: 'me', presence: 'online' })
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

class Socket {
  static latest: Socket | null = null
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  send = vi.fn<(data: string) => void>()
  close = vi.fn()
  constructor(public url: string) { Socket.latest = this }
}

const net = { down: true, posted: [] as string[] }

function setup() {
  const chat = useChatStore()
  useAuthStore().user = { ...me }
  chat.activeChannel = { ...ch }
  chat.uncategorized = [ch]
  chat.members = [me]
  return chat
}

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers()
  setActivePinia(createPinia())
  useServerFeaturesStore().list = ['messages.nonce']
  useServerFeaturesStore().loaded = true
  net.down = true
  net.posted = []
  http.handle = (url, opts) => {
    if (!url.endsWith('/messages') || opts?.method !== 'POST') return url === '/api/channels' ? { categories: [], uncategorized: [ch] } : []
    if (net.down) throw new ApiError(0, 'NETWORK', 'Network error')
    const json = opts.json as { content: string; nonce?: string }
    net.posted.push(json.content)
    return messageFixture({ id: fixtureId(100), channel_id: ch.id, user_id: me.id, content: json.content, nonce: json.nonce ?? '' })
  }
  vi.mocked(api).mockReset().mockImplementation((url: string, options?: ApiOptions) => Promise.resolve(http.handle(url, options)).then(body => { options?.onStatus?.(201); return body }) as never)
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('Notification', undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  Socket.latest = null
  vi.spyOn(window, 'addEventListener')
  vi.spyOn(document, 'addEventListener')
})
afterEach(() => {
  useChatStore().closeWebSocket()
  vi.clearAllTimers()
  vi.useRealTimers()
  for (const [type, listener, options] of vi.mocked(window.addEventListener).mock.calls) window.removeEventListener(type, listener, options)
  for (const [type, listener, options] of vi.mocked(document.addEventListener).mock.calls) document.removeEventListener(type, listener, options)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function connectAgain(chat: ReturnType<typeof setup>) {
  net.down = false
  chat.initWebSocket()
  required(Socket.latest).onopen?.()
  await tick()
}

describe('an outbox when the session runs out', () => {
  it('holds what waited as not sent: nothing goes out by itself after the next sign-in', async () => {
    beginDraftSession(me.id)
    const chat = setup()
    chat.initWebSocket() // the outbox listens for the end of the session once the socket opens
    await chat.sendMessage('written before it ran out', null, null, [], ch.id)
    suspendDrafts()
    expect(chat.outbox.map(p => [p.content, p.status, p.error])).toEqual([['written before it ran out', 'failed', t('outbox.sessionExpired')]])
    // The same account signs in again, in a fresh page.
    setActivePinia(createPinia())
    beginDraftSession(me.id)
    const again = setup()
    await connectAgain(again)
    for (let spent = 0; spent < 40000; spent += 4000) { // the socket stays up, answering its pings
      await vi.advanceTimersByTimeAsync(4000)
      again.handleWSEvent({ type: 'pong', payload: { t: Date.now() } })
    }
    expect(net.posted).toEqual([])
    expect(again.outbox.map(p => [p.content, p.status])).toEqual([['written before it ran out', 'failed']])
    // The member decides: Retry sends it.
    again.retryPending(required(again.outbox[0]).nonce ?? '')
    await vi.advanceTimersByTimeAsync(1000)
    expect(net.posted).toEqual(['written before it ran out'])
  })
})
