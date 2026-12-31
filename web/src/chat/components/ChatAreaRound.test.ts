import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import ChatArea from './ChatArea.vue'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { usePermissionsStore } from '../../stores/permissions'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useToastStore } from '../../stores/toast'
import { useCompactLayout } from '../../shared/composables/useCompactLayout'
import { PERMISSION_BITS } from '../../shared/lib/permissions'
import { serverOffset } from '../../shared/lib/clock'
import { setLocale } from '../../i18n'
import { lastChoice, rememberChoice } from '../lib/roundMemory'
import type { RoundChoice } from '../lib/rounds'
import type { Channel } from '../../types/domain'
import { categoryFixture, channelFixture, fixtureId, messageFixture, userFixture } from '../../test-fixtures.fixture'

const [CH, OTHER_CH, LOUNGE, LOBBY, FORUM, ME] = [21, 22, 23, 24, 25, 1].map(fixtureId) as [string, string, string, string, string, string]
const NOW = '2026-10-22T16:00:00Z'
const last: RoundChoice = { text: 'Among Us?', when: 'in1h', needed: 4, talkId: LOUNGE }
const UNANSWERED = 'The server didn’t answer. If your question doesn’t show up in the channel, ask again.'
const command = { id: fixtureId(30), bot_id: '00000000-0000-0000-0000-000000000000', bot_name: '', builtin: true, created_at: NOW, description: 'Ask who’s in', disabled: false, name: 'whosin', options: [] }

let w: ReturnType<typeof mount<typeof ChatArea>> | undefined
let asked: { url: string; body: Record<string, unknown> }[]
let reply: () => Response | Promise<Response>
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const compact = useCompactLayout().isCompact

const el = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`)
async function press(id: string) {
  const target = el(id)
  if (!target) throw new Error(`no ${id}`)
  target.click()
  await nextTick()
  await flushPromises()
}
async function type(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector)!
  input.value = value
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input'))
  await flushPromises()
}
const channels: Channel[] = [
  channelFixture({ id: CH, name: 'general', type: 'text' }), channelFixture({ id: OTHER_CH, name: 'other', type: 'text' }),
  channelFixture({ id: LOUNGE, name: 'Lounge', type: 'voice' }), channelFixture({ id: LOBBY, name: 'Lobby', type: 'voice', is_lobby: true }),
  channelFixture({ id: FORUM, name: 'ideas', type: 'forum' })
]
const go = async (id: string) => { useChatStore().activeChannel = channels.find(c => c.id === id)!; await flushPromises() }

async function show({ features = ['messages.rounds'], phone = false, remembered = null as RoundChoice | null, channel = CH } = {}) {
  compact.value = phone
  if (remembered) rememberChoice(ME, remembered)
  useAuthStore().user = userFixture({ id: ME, username: 'me', role: 'user' })
  useServerFeaturesStore().list = features
  const chat = useChatStore()
  chat.categories = [categoryFixture({ id: 'c', channels })]
  await go(channel)
  chat.messages = []
  w = mount(ChatArea, { attachTo: document.body })
  await flushPromises()
  return chat
}

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  asked = []
  reply = () => json(messageFixture({ id: fixtureId(50), channel_id: CH, user_id: ME, content: 'Among Us?' }), 201)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.setSystemTime(new Date(NOW))
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    const u = String(url)
    if (u.endsWith('/rounds')) { asked.push({ url: u, body: JSON.parse(String(init?.body)) }); return reply() }
    return u.endsWith('/commands') ? json([command]) : new Response(null, { status: 204 })
  }))
})
afterEach(() => {
  w?.unmount()
  w = undefined
  compact.value = false
  serverOffset.value = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('where "Who\'s in?" can be asked', () => {
  it('is offered in a text channel and in the chat of a Talk', async () => {
    await show()
    expect(el('round-button')).not.toBeNull()
    await go(LOUNGE)
    expect(el('round-button')).not.toBeNull()
  })

  it('is not offered in a forum, a conversation or its call', async () => {
    const chat = await show({ channel: FORUM })
    expect(el('round-button')).toBeNull()
    chat.dms = [{ id: OTHER_CH, call: { talk_id: LOUNGE } }] as never
    await go(OTHER_CH)
    expect(el('round-button')).toBeNull()
    await go(LOUNGE)
    expect(el('round-button')).toBeNull()
  })

  it('leaves no trace on a server that does not serve it', async () => {
    await show({ features: [], remembered: last })
    expect(el('round-button')).toBeNull()
    compact.value = true
    await flushPromises()
    await press('composer-plus')
    expect(el('round-again')).toBeNull()
    expect(document.body.textContent).not.toContain('Who’s in?')
  })
})

describe('the form', () => {
  it('opens from the button and from /whosin, and closes with the button', async () => {
    await show()
    await press('round-button')
    expect(el('round-form')).not.toBeNull()
    expect(el('round-button')?.getAttribute('aria-expanded')).toBe('true')
    await press('round-button')
    expect(el('round-form')).toBeNull()
    const field = w!.get('textarea')
    await field.setValue('/who')
    await flushPromises()
    await field.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(el('round-form')).not.toBeNull()
    expect(document.querySelector('[data-testid="poll-dialog"]')).toBeNull()
  })

  it('asks what it says: text, start, number and Talk', async () => {
    await show()
    await press('round-button')
    expect([...document.querySelectorAll('#round-talk option')].map(o => o.textContent)).toEqual(['No particular Talk', 'Lounge'])
    await type('#round-text', '  Among Us? ')
    await press('round-when-in1h')
    await press('round-more')
    await type('#round-talk', LOUNGE)
    expect(el('round-need')?.textContent).toBe('I need 4 more people')
    await press('round-ask')
    expect(asked).toEqual([{ url: `/api/channels/${CH}/rounds`, body: { text: 'Among Us?', start_time: '2026-10-22T17:00:00.000Z', needed: 4, talk_id: LOUNGE } }])
    expect(el('round-form')).toBeNull()
    expect(lastChoice(ME)).toMatchObject({ when: 'in1h', needed: 4, talkId: LOUNGE })
  })

  it('counts "now" by the server\'s clock, at the moment of asking', async () => {
    serverOffset.value = 600_000
    await show()
    await press('round-button')
    await type('#round-text', 'x')
    await vi.advanceTimersByTimeAsync(10_000)
    await press('round-ask')
    expect(asked[0]?.body['start_time']).toBe('2026-10-22T16:10:10.000Z')
  })

  it('asks for today’s nine o’clock when that is what the button still says', async () => {
    vi.setSystemTime(new Date(2026, 9, 22, 20, 59, 50))
    await show()
    await press('round-button')
    await type('#round-text', 'x')
    await press('round-when-evening')
    await vi.advanceTimersByTimeAsync(12_000)
    await press('round-ask')
    expect(asked[0]?.body['start_time']).toBe(new Date(2026, 9, 22, 21, 0).toISOString())
  })

  it('takes another time and refuses one that cannot be', async () => {
    await show()
    await press('round-button')
    await type('#round-text', 'x')
    await press('round-when-other')
    await type('[data-testid="round-time"]', '2027-01-01T20:00')
    expect(el('round-problem')?.textContent).toBe('Pick a time between now and 7 days from now.')
    await press('round-ask')
    expect(asked).toEqual([])
    const at = new Date(2026, 9, 24, 19, 30)
    await type('[data-testid="round-time"]', '2026-10-24T19:30')
    await press('round-ask')
    expect(asked[0]?.body['start_time']).toBe(at.toISOString())
    expect(lastChoice(ME)?.when).toBe('19:30')
  })

  it('moves to the field it speaks about when the time is wrong and the plan is missing', async () => {
    await show()
    await press('round-button')
    await press('round-when-other')
    await type('[data-testid="round-time"]', '2027-01-01T20:00')
    await press('round-ask')
    expect(el('round-problem')?.textContent).toBe('Pick a time between now and 7 days from now.')
    expect(document.activeElement).toBe(el('round-time'))
  })

  it('says what is missing once somebody tries, and moves there', async () => {
    await show()
    await press('round-button')
    expect(el('round-problem')).toBeNull()
    await press('round-ask')
    expect(el('round-problem')?.textContent).toBe('Say what the plan is.')
    // Beside the field it is about, not below the Talk.
    expect(el('round-problem')?.previousElementSibling?.id).toBe('round-text')
    expect(document.activeElement?.id).toBe('round-text')
    expect(asked).toEqual([])
  })

  it('asks for one to fifty', async () => {
    await show({ remembered: { ...last, needed: 1 } })
    await press('round-button')
    expect(el<HTMLButtonElement>('round-fewer')?.disabled).toBe(true)
    expect(el('round-need')?.textContent).toBe('I need 1 more person')
    for (let i = 0; i < 49; i++) await press('round-more')
    expect(el('round-need')?.textContent).toBe('I need 50 more people')
    expect(el<HTMLButtonElement>('round-more')?.disabled).toBe(true)
  })

  it('stays open with the reason when the server refuses, and a second press asks once', async () => {
    let finish: (r: Response) => void = () => undefined
    reply = () => new Promise(resolve => { finish = resolve })
    await show({ remembered: last })
    await press('round-button')
    await press('round-ask')
    document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    expect(asked).toHaveLength(1)
    finish(json({ error: { code: 'CONFLICT', message: 'you have 3 open rounds already' } }, 409))
    await flushPromises()
    expect(el('round-problem')?.textContent).toBe('You already have 3 open “Who’s in?”.')
    expect(document.querySelector<HTMLInputElement>('#round-text')?.value).toBe('Among Us?')
  })

  it('keeps the words when a press beside it closes it, and drops a Talk that is gone', async () => {
    // There is room above the composer, so the form is a panel and not a dialog.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(256, 700, 760, 52))
    const chat = await show({ remembered: last })
    await press('round-button')
    await type('#round-text', 'Chess?')
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await flushPromises()
    expect(el('round-form')).toBeNull()
    chat.categories = [categoryFixture({ id: 'c', channels: channels.filter(c => c.id !== LOUNGE) })]
    await press('round-button')
    expect(document.querySelector<HTMLInputElement>('#round-text')?.value).toBe('Chess?')
    expect(document.querySelector<HTMLSelectElement>('#round-talk')?.value).toBe('')
  })

  it.each([['with words', 'Chess?'], ['without a word yet', '']])('keeps the day and time that were picked, %s', async (_, words) => {
    await show()
    await press('round-button')
    if (words) await type('#round-text', words)
    await press('round-when-other')
    await type('[data-testid="round-time"]', '2026-10-25T19:30')
    await press('round-button')
    await press('round-button')
    expect(el('round-when-other')?.getAttribute('aria-pressed')).toBe('true')
    expect(el<HTMLInputElement>('round-time')?.value).toBe('2026-10-25T19:30')
  })

  it('keeps the picked day after a refusal, and through a look at another start', async () => {
    reply = () => json({ error: { code: 'CONFLICT', message: 'you have 3 open rounds already' } }, 409)
    await show()
    await press('round-button')
    await type('#round-text', 'Chess?')
    await press('round-when-other')
    await type('[data-testid="round-time"]', '2026-10-25T19:30')
    await press('round-ask')
    await press('round-button')
    await press('round-button')
    expect(el<HTMLInputElement>('round-time')?.value).toBe('2026-10-25T19:30')
    await press('round-when-now')
    expect(el('round-time')).toBeNull()
    await press('round-when-other')
    expect(el<HTMLInputElement>('round-time')?.value).toBe('2026-10-25T19:30')
    await type('[data-testid="round-time"]', '2026-10-26T20:00')
    await press('round-when-other')
    expect(el<HTMLInputElement>('round-time')?.value).toBe('2026-10-26T20:00')
  })

  it('keeps the picked day through a look at two other starts', async () => {
    await show()
    await press('round-button')
    await press('round-when-other')
    await type('[data-testid="round-time"]', '2026-10-25T19:30')
    await press('round-when-now')
    await press('round-when-in1h')
    await press('round-when-other')
    expect(el<HTMLInputElement>('round-time')?.value).toBe('2026-10-25T19:30')
  })

  it('starts slow mode in the channel the question went to, not in the one on screen', async () => {
    let finish: (r: Response) => void = () => undefined
    reply = () => new Promise(resolve => { finish = resolve })
    const chat = await show({ remembered: last })
    const slow = [channels[0]!, { ...channels[1]!, slow_mode_seconds: 600 }]
    const member = PERMISSION_BITS.view_channel | PERMISSION_BITS.send_messages | PERMISSION_BITS.attach_files | PERMISSION_BITS.connect
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async url => String(url).endsWith('/rounds')
      ? reply()
      : json({ owner: false, permissions: member, max_upload_mb: 50, role_ids: [], top_position: 0, catalog: [], channels: slow.map(c => ({ channel_id: c.id, permissions: member })) })))
    await usePermissionsStore().load()
    const hint = () => el('composer-limit')?.textContent ?? ''
    const askIn = async (from: number, then: number) => {
      chat.activeChannel = slow[from]!
      await flushPromises()
      await press('round-button')
      await press('round-ask')
      chat.activeChannel = slow[then]!
      await flushPromises()
      finish(json(messageFixture({ id: fixtureId(50), channel_id: slow[from]!.id }), 201))
      await flushPromises()
    }
    await askIn(0, 1)
    expect(hint()).toBe('')
    await askIn(1, 0)
    expect(hint()).toBe('')
    chat.activeChannel = slow[1]!
    await flushPromises()
    expect(hint()).toContain('10:00')
  })

  it('tells of a lost answer elsewhere too, under the connection banner', async () => {
    let fail: (error: Error) => void = () => undefined
    reply = () => new Promise((_, reject) => { fail = reject })
    await show({ remembered: last })
    useToastStore().setConnectionDown(true)
    await press('round-button')
    await press('round-ask')
    await go(OTHER_CH)
    fail(new TypeError('offline'))
    await flushPromises()
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual([UNANSWERED])
  })

  it('tells of a refusal elsewhere when the member moved on, and leaves what they write there', async () => {
    let finish: (r: Response) => void = () => undefined
    reply = () => new Promise(resolve => { finish = resolve })
    await show({ remembered: last })
    await press('round-button')
    await press('round-ask')
    await go(OTHER_CH)
    expect(el('round-form')).toBeNull()
    await press('round-button')
    await type('#round-text', 'Chess?')
    finish(json({ error: { code: 'CONFLICT', message: 'you have 3 open rounds already' } }, 409))
    await flushPromises()
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual(['You already have 3 open “Who’s in?”.'])
    expect(el('round-problem')).toBeNull()
    expect(document.querySelector<HTMLInputElement>('#round-text')?.value).toBe('Chess?')
  })
})

describe('like last time, from the "+" menu', () => {
  async function again() {
    const chat = await show({ phone: true, remembered: last })
    await press('composer-plus')
    await press('round-ask-again')
    return chat
  }

  it('stands above the menu with what it would ask', async () => {
    await show({ phone: true, remembered: last })
    await press('composer-plus')
    expect(el('round-again')?.textContent).toContain('Among Us?')
    expect(el('round-again')?.textContent).toMatch(/Today .+ · 4 people · Lounge/)
    expect(el('round-ask-again')?.getAttribute('aria-label')).toMatch(/^Ask: Among Us\?, Today .+ · 4 people · Lounge$/)
    expect([...document.querySelectorAll('[role="menuitem"]')].map(i => i.textContent?.trim())).toEqual(['Ask', 'Who’s in?', 'Upload a file or image', 'Create a poll'])
  })

  it('says now for now, and names no Talk when there was none', async () => {
    await show({ phone: true, remembered: { ...last, when: 'now', needed: 1, talkId: null } })
    await press('composer-plus')
    expect(el('round-ask-again')?.getAttribute('aria-label')).toBe('Ask: Among Us?, Now · 1 person')
  })

  it('is not there before the first question', async () => {
    await show({ phone: true })
    await press('composer-plus')
    expect(el('round-again')).toBeNull()
  })

  // The minute after the one the test starts in, on the member's clock.
  const nextMinute = new Date(Date.parse(NOW) + 60_000)
  const clock = `${String(nextMinute.getHours()).padStart(2, '0')}:${String(nextMinute.getMinutes()).padStart(2, '0')}` as RoundChoice['when']

  it('asks for the time the menu showed, though the clock passed it before the press', async () => {
    await show({ phone: true, remembered: { ...last, when: clock } })
    vi.setSystemTime(new Date(nextMinute.getTime() - 5_000))
    await press('composer-plus')
    await vi.advanceTimersByTimeAsync(8_000)
    expect(el('round-ask-again')?.getAttribute('aria-label')).toContain('Today')
    await press('round-ask-again')
    await vi.advanceTimersByTimeAsync(5_000)
    await flushPromises()
    expect(asked.map(a => a.body.start_time)).toEqual([nextMinute.toISOString()])
  })

  it('asks for the time as of now on a page that slept with the menu open', async () => {
    await show({ phone: true, remembered: { ...last, when: clock } })
    await press('composer-plus')
    // No tick of the menu's clock ran: the page slept past the time it shows.
    vi.setSystemTime(new Date(nextMinute.getTime() + 600_000))
    await press('round-ask-again')
    await vi.advanceTimersByTimeAsync(5_000)
    await flushPromises()
    expect(asked.map(a => a.body.start_time)).toEqual([new Date(nextMinute.getTime() + 24 * 3_600_000).toISOString()])
  })

  it('moves on to tomorrow in a menu that stays open', async () => {
    await show({ phone: true, remembered: { ...last, when: clock } })
    await press('composer-plus')
    await vi.advanceTimersByTimeAsync(75_000)
    expect(el('round-ask-again')?.getAttribute('aria-label')).toContain('Tomorrow')
  })

  it('asks after five seconds, the start counted from then', async () => {
    await again()
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(el('round-waiting')?.textContent).toContain('“Among Us?”')
    await vi.advanceTimersByTimeAsync(4999)
    expect(asked).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    await flushPromises()
    expect(asked).toEqual([{ url: `/api/channels/${CH}/rounds`, body: { text: 'Among Us?', start_time: '2026-10-22T17:00:05.000Z', needed: 4, talk_id: LOUNGE } }])
    expect(el('round-undo')).toBeNull()
  })

  const nothing = async () => {
    await vi.advanceTimersByTimeAsync(60_000)
    await flushPromises()
    expect(asked).toEqual([])
    expect(el('round-undo')).toBeNull()
  }

  it('asks nothing after undo, and the focus goes back to the menu', async () => {
    await again()
    expect(document.activeElement).toBe(el('composer-plus'))
    el('round-undo')!.focus()
    await press('round-undo')
    expect(document.activeElement).toBe(el('composer-plus'))
    await nothing()
  })

  it('asks nothing once the member left the channel, also when they come back', async () => {
    await again()
    await go(OTHER_CH)
    await go(CH)
    await nothing()
  })

  it('asks nothing when the page is closed or the chat goes away', async () => {
    await again()
    window.dispatchEvent(new Event('pagehide'))
    await nothing()
    await press('composer-plus')
    await press('round-ask-again')
    w!.unmount()
    w = undefined
    await nothing()
  })

  it('asks nothing on a page that slept through the seconds, and says so', async () => {
    await again()
    vi.setSystemTime(new Date(Date.parse(NOW) + 3_600_000))
    await vi.advanceTimersByTimeAsync(5000)
    expect(asked).toEqual([])
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual(['Your question didn’t go out because the page was paused in the background. Ask again.'])
  })

  it('says so when no answer came, also under the connection banner', async () => {
    reply = () => { throw new TypeError('offline') }
    useToastStore().setConnectionDown(true)
    await again()
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual([UNANSWERED])
  })

  it('says why the server refused', async () => {
    reply = () => json({ error: { code: 'RATE_LIMITED', message: 'you asked 3 rounds within 10 minutes: try again later' } }, 429)
    await again()
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual(['You asked 3 times in 10 minutes. Try again later.'])
  })
})
