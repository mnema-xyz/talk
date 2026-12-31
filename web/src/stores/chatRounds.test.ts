import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from './auth'
import { useChatStore } from './chat'
import { useEmojiStore } from './emoji'
import type { Message } from '../types/domain'
import type { ChatRound } from '../types/rest'
import { channelFixture, fixtureId, messageFixture, userFixture } from '../test-fixtures.fixture'

const CH = fixtureId(2)
const [ANNA, BEN, MAX] = [fixtureId(11), fixtureId(12), fixtureId(13)]
const round = (...yes: string[]): ChatRound => ({ start_time: '2099-01-01T20:00:00Z', closes_at: '2099-01-01T20:00:00Z', needed: 3, in: yes, state: 'open' })
const card = (n: number, state: ChatRound): Message => messageFixture({ id: fixtureId(n), channel_id: CH, round: state })
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

let answer: (url: string, body: unknown) => Response | Promise<Response>
let urls: string[]
const update = (n: number, state: ChatRound) => ({ type: 'round_update' as const, payload: { message_id: fixtureId(n), channel_id: CH, round: state } })

class Socket {
  static last: Socket
  onopen: (() => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  readyState = 1
  send = vi.fn()
  close = vi.fn()
  constructor() { Socket.last = this }
}

beforeEach(() => {
  setActivePinia(createPinia())
  urls = []
  answer = () => json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    urls.push(String(url))
    return answer(String(url), typeof init?.body === 'string' ? JSON.parse(init.body) : undefined)
  }))
  useAuthStore().user = userFixture({ id: MAX })
})
afterEach(() => { useChatStore().closeWebSocket(); vi.unstubAllGlobals() })

describe('the round of a message', () => {
  it('keeps what the channel was told when the answer to a request comes later and is older', async () => {
    const chat = useChatStore()
    chat.messages = [card(5, round())]
    let finish: (r: Response) => void = () => undefined
    answer = () => new Promise(resolve => { finish = resolve })
    const asking = chat.answerRound(CH, fixtureId(5), true)
    chat.handleWSEvent(update(5, round(MAX)))
    chat.handleWSEvent(update(5, round(MAX, ANNA)))
    finish(json(round(MAX)))
    await asking
    expect(chat.messages[0]?.round?.in).toEqual([MAX, ANNA])
  })

  it('leaves the emptied message when who asked was erased, and the round with them', async () => {
    const chat = useChatStore()
    chat.messages = [{ ...card(5, round(BEN)), content: 'Among Us?' }]
    answer = url => (url.includes('around=') ? json([messageFixture({ id: fixtureId(5), channel_id: CH, content: '' })]) : json({ error: { code: 'NOT_FOUND', message: 'round not found' } }, 404))
    await expect(chat.answerRound(CH, fixtureId(5), true)).rejects.toThrow()
    await flushPromises()
    expect(chat.messages[0]).not.toHaveProperty('round')
    expect(chat.messages[0]?.content).toBe('')
  })

  it('takes the answer when only another card was told of', async () => {
    const chat = useChatStore()
    chat.messages = [card(5, round()), card(6, round())]
    answer = () => { chat.handleWSEvent(update(6, round(BEN))); return json(round(MAX)) }
    await chat.answerRound(CH, fixtureId(5), true)
    expect(chat.messages.map(m => m.round?.in)).toEqual([[MAX], [BEN]])
  })

  it('is current in a message that waits for the reader to reach the newest end', async () => {
    const chat = useChatStore()
    chat.activeChannel = channelFixture({ id: CH, type: 'text' })
    chat.messages = [card(5, round())]
    chat.hasMoreAfter = true
    chat.handleWSEvent({ type: 'message_create', payload: card(6, round()) })
    chat.handleWSEvent(update(6, round(BEN)))
    answer = () => json([messageFixture({ id: fixtureId(5), channel_id: CH })])
    await chat.loadNewer()
    answer = () => json([])
    await chat.loadNewer()
    expect(chat.messages.find(m => m.id === fixtureId(6))?.round?.in).toEqual([BEN])
  })

  it('asks with the emoji a name stands for, and shows the message once', async () => {
    const chat = useChatStore()
    chat.activeChannel = channelFixture({ id: CH, type: 'text' })
    const emoji = { id: fixtureId(40), name: 'party', animated: false, url: '/x' }
    useEmojiStore().items = [emoji]
    let sent: unknown
    answer = (url, body) => { if (url.endsWith('/rounds')) sent = body; return json(card(7, round()), 201) }
    await chat.askRound(CH, { text: 'Now :party:', start_time: '2099-01-01T20:00:00Z', needed: 3 })
    chat.handleWSEvent({ type: 'message_create', payload: card(7, round()) })
    expect(sent).toMatchObject({ text: `Now <:party:${emoji.id}>`, needed: 3 })
    expect(chat.messages.map(m => m.id)).toEqual([fixtureId(7)])
  })
})

describe('after a reconnect', () => {
  async function reconnect(type: 'text' | 'voice', newest: Message[]) {
    vi.stubGlobal('WebSocket', Object.assign(Socket, { OPEN: 1 }))
    const chat = useChatStore()
    chat.activeChannel = channelFixture({ id: CH, type })
    // 5 is older than the newest page, 6 is in it, 7 is over.
    chat.messages = [card(5, round()), card(6, round()), card(7, { ...round(), state: 'over' })]
    chat.reconnectCount = 1
    answer = url => {
      const around = new URL(url, 'http://x').searchParams.get('around')
      if (around) return json([card(Number(around.slice(-2)), round(ANNA))])
      return url.includes('/messages?') ? json(newest) : json([])
    }
    chat.initWebSocket()
    await flushPromises()
    Socket.last.onopen?.()
    await flushPromises()
    await flushPromises()
    return { chat, single: urls.filter(url => url.includes('around=')) }
  }

  it('reads the open cards again that the newest messages did not bring', async () => {
    const { chat, single } = await reconnect('text', [card(6, round(BEN)), card(7, { ...round(), state: 'over' })])
    expect(chat.messages.map(m => m.round?.in)).toEqual([[ANNA], [BEN], []])
    expect(single).toHaveLength(1)
  })

  it('reads all open cards in the chat of a Talk, which is not loaded again', async () => {
    const { chat, single } = await reconnect('voice', [])
    expect(chat.messages.map(m => m.round?.in)).toEqual([[ANNA], [ANNA], []])
    expect(single).toHaveLength(2)
  })
})
