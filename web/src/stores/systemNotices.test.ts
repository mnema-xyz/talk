import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { loadCommunityData } from '../app/lib/communityLoad'
import { fixtureId, userFixture } from '../test-fixtures.fixture'
import { useAuthStore } from './auth'
import { useChatStore } from './chat'
import { useServerFeaturesStore } from './serverFeatures'
import { useSystemNoticesStore } from './systemNotices'

// A member who was not there when the Owner looked learns of it when they come
// back: at sign-in, or when a lost connection returns. No event tells them then.

const http = vi.hoisted(() => ({ handle: (_url: string): unknown => [] }))
vi.mock('../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../shared/lib/api')>()),
  api: vi.fn((url: string) => Promise.resolve().then(() => http.handle(url)))
}))

class FakeSocket {
  static readonly OPEN = 1
  static all: FakeSocket[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  constructor() { FakeSocket.all.push(this) }
  send() {}
  close() { this.onclose?.() }
  open() { this.readyState = 1; this.onopen?.() }
}

const at = '2026-12-22T21:14:05Z'
const notice = { id: fixtureId(70), kind: 'activity_viewed', actor_name: 'Nora', count: 1, created_at: at, last_at: at, read: false }
const health = { status: 'ok', features: ['notices.system'] }
let waiting: unknown[] = []

function answers(url: string): unknown {
  if (url === '/api/me/system-notices') return { items: waiting, unread: waiting.length }
  // Asked before a lost connection is opened again.
  if (url === '/api/auth/me') return userFixture({ id: fixtureId(1) })
  return url === '/api/health' ? health : []
}

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  FakeSocket.all = []
  waiting = []
  http.handle = answers
  useAuthStore().user = userFixture({ id: fixtureId(1) })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

const settled = () => vi.advanceTimersByTimeAsync(0)

describe('a notice written while the member was away', () => {
  it('is there after signing in', async () => {
    await useServerFeaturesStore().load()
    waiting = [notice]
    void loadCommunityData(useChatStore())
    await settled()
    expect(useSystemNoticesStore().unread).toBe(1)
  })

  it('is there after signing in to a server that could not say at once what it can do', async () => {
    let tries = 0
    http.handle = url => {
      if (url === '/api/health' && ++tries === 1) throw new Error('restarting')
      return answers(url)
    }
    await useServerFeaturesStore().load()
    waiting = [notice]
    void loadCommunityData(useChatStore())
    await settled()
    expect(useSystemNoticesStore().unread).toBe(1)
  })

  it('is there once a lost connection returned', async () => {
    await useServerFeaturesStore().load()
    const chat = useChatStore()
    chat.initWebSocket()
    FakeSocket.all[0]?.open()
    await settled()
    expect(useSystemNoticesStore().unread).toBe(0)
    FakeSocket.all[0]?.close()
    waiting = [notice]
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeSocket.all).toHaveLength(2)
    FakeSocket.all.at(-1)?.open()
    await settled()
    expect(useSystemNoticesStore().unread).toBe(1)
  })
})

describe('the notices of an account', () => {
  it('are gone after signing out, for whoever signs in next', async () => {
    await useServerFeaturesStore().load()
    waiting = [notice]
    const store = useSystemNoticesStore()
    await store.load()
    expect(store.items).toHaveLength(1)
    useChatStore().resetCommunityState()
    expect([store.items, store.unread]).toEqual([[], 0])
  })
})
