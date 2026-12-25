// What the call hears of the real connection: the store's socket, its pings and its end.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { clock } from '../lib/media/clock'
import { userFixture, webRTCHandlers } from '../test-fixtures.fixture'
import { useAuthStore } from './auth'
import { useChatStore } from './chat'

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
const socket = () => FakeSocket.opened.at(-1) as FakeSocket

describe('the connection of a call', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    FakeSocket.opened = []
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const auth = useAuthStore()
    auth.user = userFixture()
    vi.spyOn(auth, 'checkAuth').mockResolvedValue(true)
    useChatStore().initWebSocket()
    socket().onopen?.()
  })
  afterEach(() => {
    useChatStore().closeWebSocket()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('tells when I sent the ping the server answered, not when the answer came', () => {
    const chat = useChatStore(), handlers = webRTCHandlers()
    chat.setWebRTCHandlers(handlers)
    const sentAt = clock.now()
    vi.advanceTimersByTime(700)
    chat.handleWSEvent({ type: 'pong', payload: { t: socket().pings[0] as number } })
    chat.handleWSEvent({ type: 'pong', payload: { t: 1 } })
    expect(handlers.onAnswered.mock.calls).toEqual([[sentAt]])
  })

  it('tells that it is gone, and with which code', () => {
    const chat = useChatStore(), handlers = webRTCHandlers()
    chat.setWebRTCHandlers(handlers)
    socket().onclose?.({ code: 4002 })
    expect(handlers.onDropped.mock.calls).toEqual([[4002]])
    expect(chat.isConnected).toBe(false)
  })

  it('ends when the call finds a message missing, and comes back', async () => {
    const chat = useChatStore(), handlers = webRTCHandlers()
    chat.setWebRTCHandlers(handlers)
    chat.renewConnection()
    expect(handlers.onDropped).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1000)
    socket().onopen?.()
    expect(chat.reconnectCount).toBe(1)
  })
})
