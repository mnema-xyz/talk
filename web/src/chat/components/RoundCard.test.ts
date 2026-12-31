import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import RoundCard from './RoundCard.vue'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { usePermissionsStore } from '../../stores/permissions'
import { useToastStore } from '../../stores/toast'
import { useVoiceStore } from '../../stores/voice'
import { SWAP_MS } from '../composables/useSwapGuard'
import { PERMISSION_BITS } from '../../shared/lib/permissions'
import { setLocale } from '../../i18n'
import type { ChatRound } from '../../types/rest'
import type { Message } from '../../types/domain'
import { categoryFixture, channelFixture, fixtureId, messageFixture, userFixture } from '../../test-fixtures.fixture'

const confirmMock = vi.fn<(options: unknown) => Promise<boolean>>(async () => true)
vi.mock('../../shared/lib/confirm', () => ({ confirm: (options: unknown) => confirmMock(options) }))
const joinMock = vi.hoisted(() => vi.fn<(id: string) => Promise<boolean>>(async () => true))
vi.mock('../../dm/composables/useDmCall', () => ({ useDmCall: () => ({ join: joinMock }) }))

const [ME, ANNA, BEN, CH, MSG, LOUNGE] = [1, 5, 6, 2, 3, 9].map(fixtureId) as [string, string, string, string, string, string]
const NOW = '2026-10-22T16:00:00Z'

function round(overrides: Partial<ChatRound> = {}): ChatRound {
  return { start_time: '2026-10-22T19:00:00Z', closes_at: '2026-10-22T19:00:00Z', needed: 3, in: [BEN], talk_id: LOUNGE, state: 'open', ...overrides }
}

let requests: { url: string; method: string; body: unknown }[]
let replies: Record<string, () => Response | Promise<Response>>
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

function show(state: Partial<ChatRound> = {}, message: Partial<Message> = {}) {
  const chat = useChatStore()
  chat.members = [userFixture({ id: ME, display_name: 'Me' }), userFixture({ id: ANNA, display_name: 'Anna' }), userFixture({ id: BEN, display_name: 'Ben' })] as never
  chat.messages = [messageFixture({ id: MSG, channel_id: CH, user_id: ANNA, display_name: 'Anna', content: 'Among Us?', created_at: NOW, round: round(state), ...message })]
  const w = mount({ components: { RoundCard }, setup: () => ({ chat }), template: '<RoundCard v-if="chat.messages[0]" :msg="chat.messages[0]" />' })
  return { w, chat }
}
type Shown = ReturnType<typeof show>['w']
const text = (w: Shown, id: string) => w.get(`[data-testid="${id}"]`).text()
const has = (w: Shown, id: string) => w.find(`[data-testid="${id}"]`).exists()
const buttons = (w: Shown) => w.findAll('button').map(b => b.text())
const press = async (w: Shown, id: string) => { await w.get(`[data-testid="${id}"]`).trigger('click'); await flushPromises() }

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('de')
  requests = []
  replies = {}
  confirmMock.mockClear().mockResolvedValue(true)
  joinMock.mockClear()
  useAuthStore().user = userFixture({ id: ME, username: 'me', role: 'user' })
  useChatStore().categories = [categoryFixture({ id: 'c', channels: [channelFixture({ id: LOUNGE, name: 'Lounge', type: 'voice' })] })]
  vi.useFakeTimers()
  vi.setSystemTime(new Date(NOW))
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    const u = String(url)
    requests.push({ url: u, method: init?.method || 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    const key = Object.keys(replies).find(k => u.includes(k))
    return key ? replies[key]!() : json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
  }))
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('the card of a "Who\'s in?"', () => {
  it('shows the question, when and where, who is in and the empty places', () => {
    const { w } = show()
    expect(w.get('[data-testid="round"]').attributes('aria-label')).toBe('Wer ist dabei?')
    expect(w.text()).toContain('Among Us?')
    expect(text(w, 'round-when')).toMatch(/^Heute \d\d:00 · Lounge$/)
    expect(text(w, 'round-people')).toBe('Gefragt hat Anna. Dabei: Ben.')
    expect(w.findAll('[data-testid="round-in"]')).toHaveLength(1)
    expect(w.findAll('[data-testid="round-empty"]')).toHaveLength(2)
    expect(text(w, 'round-status')).toBe('1 von 3 dabei')
    expect(buttons(w)).toEqual(['Bin dabei'])
  })

  it('names no Talk that is not in the reader\'s own list', () => {
    useChatStore().categories = []
    const { w } = show({ needed: 1, in: [ME] })
    expect(text(w, 'round-when')).not.toContain('·')
    expect(w.html()).not.toContain(LOUNGE)
    expect(has(w, 'round-join')).toBe(false)
  })

  it('offers those who are part of it the Talk once enough are in, and the way out still', async () => {
    const { w } = show({ needed: 2, in: [BEN, ME] })
    expect(text(w, 'round-status')).toBe('Ihr seid genug. In 3 Stunden geht es los.')
    expect(buttons(w)).toEqual(['Talk beitreten', 'Doch nicht'])
    await press(w, 'round-join')
    expect(joinMock).toHaveBeenCalledWith(LOUNGE)
    useVoiceStore().currentChannelId = LOUNGE
    await flushPromises()
    expect(buttons(w)).toEqual(['Doch nicht'])
    expect(has(w, 'round-in-talk')).toBe(true)
  })

  it('lets one more say yes when enough are in, without offering the Talk first', () => {
    expect(buttons(show({ needed: 1 }).w)).toEqual(['Bin dabei'])
  })

  it.each([
    ['called_off', 'Anna hat die Runde abgesagt.'], ['too_few', 'Diesmal waren es zu wenige (1 von 3).'], ['over', 'Vorbei. 1 von 3 war dabei.'], ['postponed', '1 von 3 dabei']
  ])('has no buttons in the state %s', (state, sentence) => {
    for (const user_id of [ANNA, ME]) {
      const { w } = show({ state, ...(state === 'called_off' ? {} : {}) }, { user_id })
      expect(buttons(w)).toEqual([])
      if (user_id === ANNA) expect(text(w, 'round-status')).toBe(sentence)
    }
  })

  it('takes its buttons away when its end passes, before the server says so', async () => {
    const { w } = show()
    await vi.advanceTimersByTimeAsync(3 * 3_600_000)
    expect(buttons(w)).toEqual([])
  })

  it('says why a member without the right to react cannot answer', async () => {
    const seen = PERMISSION_BITS.view_channel
    replies['/api/permissions'] = () => json({ owner: false, permissions: seen, max_upload_mb: 50, role_ids: [], top_position: 0, catalog: [], channels: [{ channel_id: CH, permissions: seen }] })
    await usePermissionsStore().load()
    const { w } = show()
    expect(buttons(w)).toEqual([])
    expect(text(w, 'round-cannot-answer')).toBe('In diesem Kanal kannst du nicht zusagen.')
  })
})

describe('answering', () => {
  it('says yes and takes it back with the same button', async () => {
    replies['/round/answer'] = () => json(round({ in: (requests.at(-1)!.body as { in: boolean }).in ? [BEN, ME] : [BEN] }))
    const { w } = show()
    const button = w.get('[data-testid="round-answer"]').element
    await press(w, 'round-answer')
    expect(requests.at(-1)).toEqual({ url: `/api/channels/${CH}/messages/${MSG}/round/answer`, method: 'PUT', body: { in: true } })
    expect(text(w, 'round-status')).toBe('2 von 3 dabei')
    expect(text(w, 'round-answer')).toBe('Doch nicht')
    await vi.advanceTimersByTimeAsync(SWAP_MS)
    await press(w, 'round-answer')
    expect(requests.at(-1)!.body).toEqual({ in: false })
    expect(text(w, 'round-answer')).toBe('Bin dabei')
    expect(w.get('[data-testid="round-answer"]').element).toBe(button)
  })

  it('sends one answer for two quick presses', async () => {
    let finish: (r: Response) => void = () => undefined
    replies['/round/answer'] = () => new Promise(resolve => { finish = resolve })
    const { w } = show()
    await press(w, 'round-answer')
    expect(w.get('[data-testid="round-answer"]').attributes('aria-disabled')).toBe('true')
    await press(w, 'round-answer')
    expect(requests).toHaveLength(1)
    finish(json(round({ in: [BEN, ME] })))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(SWAP_MS)
    expect(w.get('[data-testid="round-answer"]').attributes('aria-disabled')).toBeUndefined()
  })

  it('says why it was refused and reads the card anew', async () => {
    replies['/round/answer'] = () => json({ error: { code: 'CONFLICT', message: 'this round is over' } }, 409)
    replies['around='] = () => json([messageFixture({ id: MSG, channel_id: CH, round: round({ state: 'called_off' }) })])
    const { w } = show()
    await press(w, 'round-answer')
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual(['Dieses „Wer ist dabei?“ ist vorbei.'])
    expect(text(w, 'round-status')).toBe('Anna hat die Runde abgesagt.')
    expect(buttons(w)).toEqual([])
  })

  it('keeps the card as it was when there were too many answers', async () => {
    replies['/round/answer'] = () => json({ error: { code: 'RATE_LIMITED', message: 'too many requests' } }, 429)
    replies['around='] = () => json([messageFixture({ id: MSG, channel_id: CH, round: round() })])
    const { w } = show()
    await press(w, 'round-answer')
    expect(useToastStore().toasts).toHaveLength(1)
    expect(text(w, 'round-status')).toBe('1 von 3 dabei')
    expect(buttons(w)).toEqual(['Bin dabei'])
  })
})

describe('the card of who asked', () => {
  const mine = { user_id: ME, display_name: 'Me' }

  it('can be called off from the start, and gone ahead with 15 minutes before', async () => {
    const { w } = show({ in: [BEN, ANNA] }, mine)
    expect(buttons(w)).toEqual(['Runde absagen'])
    await vi.advanceTimersByTimeAsync(165 * 60_000)
    expect(text(w, 'round-status')).toBe('Es fehlt noch 1. Trotzdem starten?')
    expect(buttons(w)).toEqual(['Trotzdem starten', 'Runde absagen'])
  })

  it('offers no going ahead while nobody is in', async () => {
    vi.setSystemTime(new Date('2026-10-22T18:50:00Z'))
    const { w } = show({ in: [] }, mine)
    expect(text(w, 'round-status')).toBe('Bisher ist niemand dabei.')
    expect(buttons(w)).toEqual(['Runde absagen'])
  })

  it('goes ahead with those who are in', async () => {
    vi.setSystemTime(new Date('2026-10-22T18:50:00Z'))
    replies['/round/go'] = () => json(round({ needed: 1, closes_at: '2026-10-22T21:00:00Z' }))
    const { w } = show({}, mine)
    await press(w, 'round-go')
    expect(requests).toEqual([{ url: `/api/channels/${CH}/messages/${MSG}/round/go`, method: 'POST', body: undefined }])
    expect(text(w, 'round-status')).toBe('Ihr seid genug. In 10 Minuten geht es los.')
    expect(buttons(w)).toEqual(['Talk beitreten', 'Runde absagen'])
  })

  it('asks before it calls off, naming who is told', async () => {
    replies['/round/cancel'] = () => json(round({ state: 'called_off' }))
    const { w } = show({ in: [BEN, ANNA] }, mine)
    confirmMock.mockResolvedValueOnce(false)
    await press(w, 'round-call-off')
    expect(confirmMock).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Runde absagen?', body: 'Ben und Anna haben zugesagt. Wer zugesagt hat, bekommt normalerweise Bescheid. Das lässt sich nicht rückgängig machen.' }))
    expect(requests).toEqual([])
    await press(w, 'round-call-off')
    expect(requests.map(r => r.url)).toEqual([`/api/channels/${CH}/messages/${MSG}/round/cancel`])
    expect(text(w, 'round-status')).toBe('Du hast die Runde abgesagt.')
  })

  it('says why calling off was refused', async () => {
    replies['/round/cancel'] = () => json({ error: { code: 'CONFLICT', message: 'this round is over' } }, 409)
    const { w } = show({}, mine)
    await press(w, 'round-call-off')
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual(['Dieses „Wer ist dabei?“ ist vorbei.'])
  })
})

describe('the rest of a double click on the card', () => {
  const answers = () => requests.filter(r => r.url.endsWith('/round/answer') || r.url.endsWith('/round/go'))
  beforeEach(() => {
    replies['/round/answer'] = () => json(round({ needed: 2, in: (requests.at(-1)!.body as { in: boolean }).in ? [BEN, ME] : [BEN] }))
  })
  /** A second press of the same hand: on whatever button is there by then. */
  const pressAll = async (w: Shown) => {
    for (const button of w.findAll('button')) {
      await button.trigger('pointerdown', { button: 0 })
      await button.trigger('pointerup')
      await button.trigger('click')
    }
    await flushPromises()
  }

  it.each([150, 300])('after the last yes neither joins the Talk nor takes the yes back (%i ms)', async gap => {
    const { w } = show({ needed: 2, in: [BEN] })
    await press(w, 'round-answer')
    expect(buttons(w)).toEqual(['Talk beitreten', 'Doch nicht'])
    await vi.advanceTimersByTimeAsync(gap)
    await pressAll(w)
    expect(joinMock).not.toHaveBeenCalled()
    expect(answers()).toHaveLength(1)
    expect(w.get('[data-testid="round-answer"]').attributes('aria-disabled')).toBe('true')
    await vi.advanceTimersByTimeAsync(SWAP_MS)
    await press(w, 'round-join')
    expect(joinMock).toHaveBeenCalledOnce()
  })

  it.each([150, 300])('after a yes that was not the last one keeps the yes (%i ms)', async gap => {
    const { w } = show({ needed: 3, in: [BEN] })
    replies['/round/answer'] = () => json(round({ needed: 3, in: [BEN, ME] }))
    await press(w, 'round-answer')
    await vi.advanceTimersByTimeAsync(gap)
    await pressAll(w)
    expect(answers()).toHaveLength(1)
    expect(text(w, 'round-answer')).toBe('Doch nicht')
  })

  it.each([150, 300])('after "go ahead" does not become a join (%i ms)', async gap => {
    replies['/round/go'] = () => json(round({ needed: 1, in: [BEN], start_time: '2026-10-22T16:10:00Z' }))
    const { w } = show({ needed: 3, in: [BEN], start_time: '2026-10-22T16:10:00Z' }, { user_id: ME })
    await press(w, 'round-go')
    expect(has(w, 'round-join')).toBe(true)
    await vi.advanceTimersByTimeAsync(gap)
    await pressAll(w)
    expect(joinMock).not.toHaveBeenCalled()
    expect(answers()).toHaveLength(1)
  })

  it.each([150, 300])('takes no press that was meant for the button before somebody else\'s yes (%i ms)', async gap => {
    const { w, chat } = show({ needed: 1, in: [] })
    chat.messages[0]!.round = round({ needed: 1, in: [BEN] })
    await vi.advanceTimersByTimeAsync(gap)
    await pressAll(w)
    expect(answers()).toEqual([])
    await vi.advanceTimersByTimeAsync(SWAP_MS)
    await press(w, 'round-answer')
    expect(answers()).toHaveLength(1)
  })

  it('takes no second Enter, pressed or held', async () => {
    const { w } = show({ needed: 2, in: [BEN] })
    await press(w, 'round-answer')
    const answer = w.get('[data-testid="round-answer"]').element
    const key = (repeat: boolean) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
      answer.dispatchEvent(event)
      return event.defaultPrevented
    }
    await vi.advanceTimersByTimeAsync(150)
    expect(key(false), 'pressed twice').toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(key(true), 'held').toBe(true)
  })

  it.each([['round-go', { needed: 3, in: [BEN] }], ['round-call-off', { needed: 3, in: [BEN] }]])('leaves the focus on the card when %s goes away', async (id, state) => {
    replies['/round/go'] = () => json(round({ needed: 1, in: [BEN], start_time: '2026-10-22T16:10:00Z' }))
    replies['/round/cancel'] = () => json(round({ state: 'called_off' }))
    const chat = useChatStore()
    const { w } = show({ ...state, start_time: '2026-10-22T16:10:00Z' }, { user_id: ME })
    document.body.append(w.element)
    const button = w.get<HTMLButtonElement>(`[data-testid="${id}"]`).element
    button.focus()
    // Vue takes no click in the very millisecond a button came.
    await vi.advanceTimersByTimeAsync(1)
    button.click()
    await flushPromises()
    if (id === 'round-call-off') { chat.messages[0]!.round = round({ state: 'called_off' }); await flushPromises() }
    expect(document.activeElement).toBe(w.get('[data-testid="round"]').element)
    w.unmount()
    w.element.remove()
  })
})
