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
  readonly pings: number[] = []
  constructor(public url: string) { FakeSocket.opened.push(this) }
  send(data: string) {
    const { type, payload } = JSON.parse(data) as { type: string, payload: { t: number } }
    if (type === 'ping') this.pings.push(payload.t)
  }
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

  const answer = () => { for (const t of socket().pings.splice(0)) tells('pong', { t }) }
  /** The device sleeps: no timer runs, and only the wall clock goes on (or both clocks do, on a device that counts sleep). */
  const sleeps = (ms: number, bothClocks: boolean) => {
    vi.setSystemTime(Date.now() + ms)
    if (bothClocks) {
      const now = performance.now.bind(performance)
      vi.spyOn(performance, 'now').mockImplementation(() => now() + ms)
    }
  }

  it.each([
    ['nothing', 120_000, false], ['a frame', 120_000, false], ['an answer to a ping from before', 120_000, false], ['a frame', 600_000, false],
    ['a frame', 120_000, true], ['an answer to a ping from before', 600_000, true],
  ])('a laptop that slept reads %s that waited for it, and then that the connection is gone (%i ms, both clocks: %s): that is no sign of life', async (waiting, ms, bothClocks) => {
    await vi.advanceTimersByTimeAsync(5000)
    answer()
    await vi.advanceTimersByTimeAsync(5000)
    sleeps(ms, bothClocks)
    if (waiting === 'a frame') tells('voice_speaking', { channel_id: TALK, user_id: bo, active: true })
    if (waiting === 'an answer to a ping from before') answer()
    socket().onclose?.()
    await reconnects(1000)
    list('11:00:00', bo)
    expect(awaited()).toEqual([])
    expect(useVoiceStore().seatLost).toBe(1)
  })

  it('counts from the last ping that was answered: a restart after a long quiet time is still one', async () => {
    for (let round = 0; round < 24; round++) {
      await vi.advanceTimersByTimeAsync(5000)
      answer()
    }
    socket().onclose?.()
    await reconnects(1000)
    list('11:00:00', bo)
    expect(awaited()).toEqual([cy])
    expect(useVoiceStore().seatLost).toBe(0)
  })

  it('a member is not awaited for longer because the device slept meanwhile', async () => {
    socket().onclose?.()
    await reconnects(1000)
    list('11:00:00', bo)
    expect(awaited()).toEqual([cy])
    sleeps(45_000, false)
    // Awake, and the connection has survived it.
    await vi.advanceTimersByTimeAsync(5000)
    answer()
    expect(awaited()).toEqual([])
  })

  it('nor because no list comes after the next drop', async () => {
    socket().onclose?.()
    await reconnects(1000)
    list('11:00:00', me, bo)
    expect(awaited()).toEqual([cy])
    socket().onclose?.()
    await reconnects(1000)
    // The server has the client on the line, but its list cannot be read.
    for (let round = 0; round < 6; round++) {
      expect(awaited()).toEqual([cy])
      await vi.advanceTimersByTimeAsync(5000)
      answer()
    }
    expect(awaited()).toEqual([])
  })

  it('a request for the members that failed while the server was away says nothing about the one after the restart', async () => {
    const chat = useChatStore()
    socket().onclose?.()
    vi.mocked(api).mockRejectedValueOnce(new Error('connection refused'))
    await chat.fetchMembers()
    expect(chat.membersUnknown).toBe(true)
    // The connection is back, the members are asked for again, and the first list of the Talk comes before the answer.
    let answered: (members: unknown[]) => void = () => undefined
    vi.mocked(api).mockImplementation(path => path === '/api/members' ? new Promise(resolve => { answered = resolve }) : Promise.resolve([]))
    await reconnects(1000)
    list('11:00:00', bo)
    expect(awaited()).toEqual([cy])
    expect(chat.membersUnknown).toBe(false)
    answered([])
    await vi.advanceTimersByTimeAsync(0)
    expect(chat.membersUnknown).toBe(false)
    // One that fails on this connection counts until a list has come, not only until somebody asks again.
    vi.mocked(api).mockRejectedValueOnce(new Error('502'))
    await chat.fetchMembers()
    void chat.fetchMembers()
    expect(chat.membersUnknown).toBe(true)
    answered([])
    await vi.advanceTimersByTimeAsync(0)
    expect(chat.membersUnknown).toBe(false)
    vi.mocked(api).mockImplementation(() => Promise.resolve([]))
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
