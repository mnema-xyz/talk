// The whole way from the socket to the call's roster when the server restarts
// under a Talk: the chat store's real connection, the voice store and the watcher
// that tells the media group (stores/voice/awaited.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { fixtureId, userFixture, voiceUserFixture } from '../test-fixtures.fixture'
import { api } from '../shared/lib/api'
import { useAuthStore } from './auth'
import { useChatStore } from './chat'
import { useVoiceStore } from './voice'

vi.mock('../talk/lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))
vi.mock('../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../shared/lib/api')>()),
  api: vi.fn(() => Promise.resolve([]))
}))

class FakeSocket {
  static opened: FakeSocket[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event?: { code?: number }) => void) | null = null
  constructor(public url: string) { FakeSocket.opened.push(this) }
  send() { return undefined }
  close() { return undefined }
}

const [me, bo, cy, TALK] = [fixtureId(1), fixtureId(2), fixtureId(3), fixtureId(90)] as [string, string, string, string]
const socket = () => FakeSocket.opened.at(-1) as FakeSocket
const tells = (type: string, payload: unknown) => { socket().onmessage?.({ data: JSON.stringify({ type, payload }) }) }
const list = (time: string, ...ids: string[]) => tells('voice_snapshot', { [TALK]: Object.fromEntries(ids.map(id => [id, voiceUserFixture({ id, joined_at: `2026-01-01T${time}Z` })])) })

async function reconnects(afterMs: number) {
  const before = FakeSocket.opened.length
  await vi.advanceTimersByTimeAsync(afterMs)
  expect(FakeSocket.opened.length).toBeGreaterThan(before)
  socket().onopen?.()
}

describe('a server that restarts under my Talk', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    FakeSocket.opened = []
    vi.stubGlobal('WebSocket', FakeSocket)
    const auth = useAuthStore()
    auth.user = userFixture({ id: me })
    vi.spyOn(auth, 'checkAuth').mockResolvedValue(true)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    useChatStore().initWebSocket()
    socket().onopen?.()
    list('10:00:00', me, bo, cy)
    useVoiceStore().setChannel(TALK)
  })
  afterEach(() => {
    useChatStore().closeWebSocket()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
  const awaited = () => Object.keys(useVoiceStore().awaited)

  it('is noticed from the drop of the socket and the first list after it', async () => {
    socket().onclose?.()
    await reconnects(1000)
    list('11:00:00', bo)
    expect(awaited()).toEqual([cy])
    expect(useVoiceStore().seatLost).toBe(0)
  })

  it('a connect that fails in between does not make the drop any later', async () => {
    socket().onclose?.()
    for (const wait of [1000, 2000, 4000, 8000]) {
      await vi.advanceTimersByTimeAsync(wait)
      socket().onclose?.()
    }
    await reconnects(16_000)
    list('11:00:00', bo)
    expect(awaited()).toEqual([])
    expect(useVoiceStore().seatLost).toBe(1)
  })

  it('a laptop that slept counts from the last frame before the sleep', async () => {
    vi.setSystemTime(Date.now() + 120_000)
    socket().onclose?.()
    await reconnects(1000)
    list('11:00:00', bo)
    expect(awaited()).toEqual([])
    expect(useVoiceStore().seatLost).toBe(1)
  })

  it('says that the members are not known when their list cannot be read', async () => {
    const chat = useChatStore()
    await chat.fetchMembers()
    expect(chat.membersUnknown).toBe(false)
    vi.mocked(api).mockRejectedValueOnce(new Error('502'))
    await chat.fetchMembers()
    expect(chat.membersUnknown).toBe(true)
    await chat.fetchMembers()
    expect(chat.membersUnknown).toBe(false)
  })
})
