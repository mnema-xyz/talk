import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from './auth'
import { useChatStore } from './chat'
import { useVoiceTextStore } from './voiceText'
import { messageFixture, fixtureId, userFixture } from '../test-fixtures.fixture'
import type { ApiOptions } from '../shared/lib/api'

const apiMock = vi.fn<(path: string, options?: ApiOptions) => Promise<unknown>>()
vi.mock('../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../shared/lib/api')>()),
  api: (...args: [path: string, options?: ApiOptions]) => apiMock(...args)
}))

const MEDIA = fixtureId(60)
const MESSAGE = fixtureId(5)

beforeEach(async () => {
  setActivePinia(createPinia())
  apiMock.mockReset()
  apiMock.mockResolvedValue({ state: 'waiting' })
  await useVoiceTextStore().ask(MEDIA, MESSAGE)
})

describe('the chat store and the text of voice messages', () => {
  it('hands the voice_text event on', () => {
    useChatStore().handleWSEvent({ type: 'voice_text', payload: { channel_id: fixtureId(2), message_id: MESSAGE, media_id: MEDIA, state: 'done', text: 'hi' } })
    expect(useVoiceTextStore().entries.get(MEDIA)?.text).toBe('hi')
  })

  it('drops the text with its message', () => {
    const chat = useChatStore()
    chat.messages = [messageFixture({ id: MESSAGE })]
    chat.handleWSEvent({ type: 'message_delete', payload: { id: MESSAGE, channel_id: fixtureId(2), parent_id: null } })
    expect(useVoiceTextStore().entries.size).toBe(0)
  })

  it('forgets every text with the community', () => {
    useChatStore().resetCommunityState()
    expect(useVoiceTextStore().entries.size).toBe(0)
  })

  it('asks again after a reconnect, not on the first connection', () => {
    vi.useFakeTimers()
    const sockets: { onopen: (() => void) | null }[] = []
    vi.stubGlobal('WebSocket', function Socket() {
      const socket = { onopen: null, send() {}, close() {} }
      sockets.push(socket)
      return socket
    })
    useAuthStore().user = userFixture({ id: fixtureId(1) })
    const resync = vi.spyOn(useVoiceTextStore(), 'resync').mockResolvedValue()
    const chat = useChatStore()
    chat.initWebSocket()
    sockets.at(-1)!.onopen!()
    expect(resync).not.toHaveBeenCalled()
    chat.closeWebSocket()
    chat.reconnectCount = 1
    chat.initWebSocket()
    sockets.at(-1)!.onopen!()
    expect(resync).toHaveBeenCalledOnce()
    chat.closeWebSocket()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
})
