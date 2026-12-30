import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import GuestApp from './GuestApp.vue'
import { keepVisitInTab } from '../lib/guestTab'
import { GuestApiError, type GuestApi } from '../lib/guestApi'
import { createFixtureGuestCall } from '../lib/guestCall'
import { createFixtureGuestLive, type FixtureGuestLive } from '../lib/guestLive'
import { guestI18nPlugin, setGuestLocale, t } from '../lib/guestI18n'
import { tooltip } from '../../directives/tooltip'
import type { GuestCheckAnswer, GuestMe, GuestchatMessage } from '../../types/rest'

const SECRET_CODE = 'x7Kp2mQa'

const TALK_ME: GuestMe = {
  id: '22222222-2222-2222-2222-222222222222',
  name: 'Max',
  membership: 'none',
  place: { scope: 'talk', name: 'Game night' },
  channel_id: '33333333-3333-3333-3333-333333333333',
  can_write: true,
  can_react: true,
  can_speak: true,
  entered_at: '2026-12-25T10:00:00Z',
  ends_at: '2026-12-25T22:00:00Z'
}

const CHAT_ME: GuestMe = { ...TALK_ME, place: { scope: 'chat', name: 'playtests' }, can_speak: false }
const POST_ID = '44444444-4444-4444-4444-444444444444'
const FORUM_ME: GuestMe = {
  ...TALK_ME,
  place: { scope: 'post', name: 'design', title: 'Which cave should open the demo?' },
  post_id: POST_ID,
  can_speak: false
}

function msg(id: string, authorId: string, name: string, text: string, isGuest = false): GuestchatMessage {
  return {
    id,
    author: { id: authorId, name, is_guest: isGuest, is_bot: false },
    text,
    created_at: '2026-12-25T10:01:00Z',
    is_edited: false,
    files: [],
    reactions: [],
    for_you: false
  }
}

function makeApi(overrides: Partial<GuestApi> = {}): GuestApi {
  const openCheck: GuestCheckAnswer = {
    valid: true,
    state: 'open',
    people: 3,
    place: { scope: 'talk', name: 'Game night' },
    rules: { version: 1, text: '1. Be kind.\n2. No recording.' },
    ticket: 't1'
  }
  return {
    fetchHealth: vi.fn().mockResolvedValue({ communityName: 'Lantern Fox Studio', communityIcon: '', guestsOpen: true }),
    getMe: vi.fn().mockResolvedValue(null),
    createChallenge: vi.fn().mockResolvedValue({ challenge: 'c1', tasks: 2, bits: 4 }),
    checkLink: vi.fn().mockResolvedValue(openCheck),
    enter: vi.fn().mockResolvedValue(TALK_ME),
    askAgain: vi.fn(),
    askMembership: vi.fn().mockResolvedValue(undefined),
    signUp: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn().mockResolvedValue(undefined),
    listMessages: vi.fn().mockResolvedValue([msg('m1', 'u-anna', 'Anna Vogt', 'Welcome')]),
    postMessage: vi.fn().mockImplementation(async (text: string) => msg('m-own', TALK_ME.id, 'Max', text, true)),
    editMessage: vi.fn().mockImplementation(async (id: string, text: string) => ({ ...msg(id, TALK_ME.id, 'Max', text, true), is_edited: true })),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    toggleReaction: vi.fn().mockResolvedValue({ message_id: 'm1', reactions: [{ emoji: '👍', count: 1, mine: true }] }),
    ...overrides
  }
}

const mounted: VueWrapper[] = []
function mountGuest(props: Record<string, unknown>) {
  const w = mount(GuestApp, {
    props,
    global: { plugins: [guestI18nPlugin], directives: { tooltip } }
  })
  mounted.push(w)
  return w
}

afterEach(() => {
  while (mounted.length) mounted.pop()?.unmount()
})

beforeEach(() => {
  setGuestLocale('en')
  // The visits these tests find are those of this tab: a reload.
  sessionStorage.clear()
  keepVisitInTab(TALK_ME.id)
  document.title = 'Mnema Talk'
})

describe('GuestApp end-to-end flows and rules', () => {
  // The page loads the call only when a visit needs it. On a busy computer that takes longer than a test waits for an answer.
  beforeAll(() => import('../call/guestTalk'), 60_000)

  it('asks a new tab before it takes up the visit, and starts anew when told to', async () => {
    sessionStorage.clear()
    const getMe = vi.fn().mockResolvedValueOnce(CHAT_ME).mockResolvedValue(null)
    const api = makeApi({ getMe })
    const liveFactory = vi.fn()
    const w = mountGuest({ initialCode: 'x7Kp2mQa', apiClient: api, liveFactory, solveFn: vi.fn().mockResolvedValue([1, 2]) })
    await flushPromises()
    expect(w.get('[data-testid="guest-resume-continue"]').text()).toBe('Continue as Max')
    expect(liveFactory).not.toHaveBeenCalled()
    await w.get('[data-testid="guest-resume-new"]').trigger('click')
    await flushPromises()
    expect(api.leave).toHaveBeenCalled()
    expect(w.get<HTMLInputElement>('[data-testid="guest-name-input"]').element.value).toBe('')
  })

  it('goes on with the earlier visit from the door', async () => {
    sessionStorage.clear()
    const liveFactory = vi.fn(() => createFixtureGuestLive())
    const w = mountGuest({ initialCode: 'x7Kp2mQa', apiClient: makeApi({ getMe: vi.fn().mockResolvedValue(CHAT_ME) }), liveFactory })
    await flushPromises()
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(liveFactory).toHaveBeenCalledWith(CHAT_ME)
  })

  it('completes Door -> Mic -> seat-first Talk without leaking the code or loading chat before a seat', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    let live!: FixtureGuestLive
    const api = makeApi()
    const wrapper = mountGuest({
      initialCode: SECRET_CODE,
      apiClient: api,
      solveFn: vi.fn().mockResolvedValue([1, 2]),
      liveFactory: () => {
        live = createFixtureGuestLive([
          { type: 'voice_snapshot', payload: { participants: [{ id: 'u-anna', displayName: 'Anna Vogt', avatarUrl: '', isGuest: false, muted: false, deafened: false, speaking: true, joinedAt: '' }] } },
          { type: 'voice_rooms', payload: { startedAt: '2026-12-25T10:00:00Z' } }
        ])
        return live
      },
      callFactory: () => createFixtureGuestCall({ micState: 'idle' }, 'granted')
    })
    await flushPromises()

    expect(wrapper.find('[data-testid="guest-door-heading"]').text()).toBe('Lantern Fox Studio')
    expect(document.title).toBe('Lantern Fox Studio')
    expect(document.title).not.toContain(SECRET_CODE)
    expect(wrapper.text()).not.toContain(SECRET_CODE)

    await wrapper.find('[data-testid="guest-name-input"]').setValue('Max')
    await wrapper.find('[data-testid="guest-accept-checkbox"]').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    // While on GuestMicPrompt (no Talk seat yet), chat messages must NOT be requested.
    expect(wrapper.find('[data-testid="guest-mic-prompt"]').exists()).toBe(true)
    expect(api.listMessages).not.toHaveBeenCalled()

    await wrapper.find('[data-testid="guest-mic-allow"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="guest-talk-view"]').exists()).toBe(true)
    expect(live.joinTalkCount).toBe(1)
    expect(api.listMessages).toHaveBeenCalledTimes(1)
    expect(wrapper.find('input[type="file"]').exists()).toBe(false)
    expect(wrapper.text().toLowerCase()).not.toMatch(/screen share|camera|poll|pin message|forward/)

    live.push({ type: 'guest_state', payload: { can_write: false, can_react: false, can_speak: false, ended: 'removed' } })
    await flushPromises()
    expect(wrapper.find('[data-testid="guest-end-screen"]').attributes('data-end-kind')).toBe('removed')
    expect(wrapper.text()).toContain('You are out of the Talk')

    for (const call of [...warn.mock.calls, ...err.mock.calls]) {
      expect(JSON.stringify(call)).not.toContain(SECRET_CODE)
    }
    warn.mockRestore()
    err.mockRestore()
  })

  it('supports Talk message CRUD, reactions, mute/deafen, seat-loss end screens and signed_up redirect', async () => {
    let live!: FixtureGuestLive
    const onSignIn = vi.fn()
    const wrapper = mountGuest({
      initialCode: SECRET_CODE,
      apiClient: makeApi({ getMe: vi.fn().mockResolvedValue(TALK_ME) }),
      liveFactory: () => {
        live = createFixtureGuestLive([
          { type: 'voice_snapshot', payload: { participants: [{ id: 'u-anna', displayName: 'Anna Vogt', avatarUrl: '', isGuest: false, muted: false, deafened: false, speaking: false, joinedAt: '' }] } }
        ])
        return live
      },
      callFactory: () => createFixtureGuestCall({ micState: 'granted' }),
      onSignIn
    })
    await flushPromises()

    await wrapper.find('[data-testid="guest-msg-reply"]').trigger('click')
    expect(wrapper.find('[data-testid="guest-reply-bar"]').exists()).toBe(true)
    await wrapper.find('[data-testid="guest-composer-input"]').setValue('Hello everyone')
    await wrapper.find('[data-testid="guest-composer"] form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Hello everyone')

    await wrapper.find('[data-testid="guest-msg-edit"]').trigger('click')
    await wrapper.find('[data-testid="guest-edit-input"]').setValue('Hello updated')
    await wrapper.find('[data-testid="guest-edit-input"]').element.closest('form')?.dispatchEvent(new Event('submit'))
    await flushPromises()
    expect(wrapper.text()).toContain('Hello updated')

    await wrapper.find('[data-testid="guest-msg-react"]').trigger('click')
    await wrapper.find('[data-testid="guest-reaction-picker"] button').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="guest-reaction-pill"]').exists()).toBe(true)

    await wrapper.find('[data-testid="guest-msg-delete"]').trigger('click')
    await wrapper.find('[data-testid="guest-delete-yes"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Hello updated')

    await wrapper.find('[data-testid="guest-mute-button"]').trigger('click')
    await wrapper.find('[data-testid="guest-deafen-button"]').trigger('click')
    await wrapper.find('[data-testid="guest-msg-reply"]').trigger('click')
    await wrapper.find('[data-testid="guest-reply-cancel"]').trigger('click')

    live.push({ type: 'voice_kicked', payload: { reason: 'nobody_here' } })
    await flushPromises()
    expect(wrapper.find('[data-testid="guest-end-screen"]').attributes('data-end-kind')).toBe('nobody_here')

    // Another tab signing up redirects to the members' page cleanly.
    let live2!: FixtureGuestLive
    mountGuest({
      initialCode: SECRET_CODE,
      apiClient: makeApi({ getMe: vi.fn().mockResolvedValue(CHAT_ME) }),
      liveFactory: () => { live2 = createFixtureGuestLive(); return live2 },
      onSignIn
    })
    await flushPromises()
    live2.push({ type: 'guest_state', payload: { can_write: false, can_react: false, can_speak: false, ended: 'signed_up' } })
    await flushPromises()
    expect(onSignIn).toHaveBeenCalledTimes(1)
  })

  it('renders GuestChat and GuestForum with root post, replies, arrival divider and GuestMark', async () => {
    const chatWrapper = mountGuest({
      initialCode: SECRET_CODE,
      apiClient: makeApi({ getMe: vi.fn().mockResolvedValue(CHAT_ME) }),
      liveFactory: () => createFixtureGuestLive()
    })
    await flushPromises()
    expect(chatWrapper.find('[data-testid="guest-chat-view"]').exists()).toBe(true)
    expect(chatWrapper.find('[data-testid="guest-arrival-divider"]').exists()).toBe(true)
    expect(chatWrapper.find('input[type="file"]').exists()).toBe(false)

    const forumWrapper = mountGuest({
      initialCode: SECRET_CODE,
      apiClient: makeApi({
        getMe: vi.fn().mockResolvedValue(FORUM_ME),
        listMessages: vi.fn().mockResolvedValue([
          msg(POST_ID, 'u-theo', 'Theo Brandt', 'The warm cave is clearer.'),
          msg('r1', 'u-priya', 'Priya Nair', 'Agreed.'),
          msg('r2', FORUM_ME.id, 'Max', 'Warm, clearly.', true)
        ])
      }),
      liveFactory: () => createFixtureGuestLive()
    })
    await flushPromises()
    expect(forumWrapper.find('[data-testid="guest-forum-view"]').exists()).toBe(true)
    expect(forumWrapper.find('[data-testid="guest-forum-title"]').text()).toBe('Which cave should open the demo?')
    expect(forumWrapper.find('[data-testid="guest-forum-replies-count"]').text()).toContain('2 replies')
    expect(forumWrapper.find('[data-testid="guest-mark"]').exists()).toBe(true)
  })

  it('shows GuestInApp hint when microphone is unavailable and switches cleanly between DE and EN', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const wrapper = mountGuest({
      initialCode: SECRET_CODE,
      apiClient: makeApi({ getMe: vi.fn().mockResolvedValue(TALK_ME) }),
      liveFactory: () => createFixtureGuestLive(),
      callFactory: () => createFixtureGuestCall({ micState: 'in_app_blocked' })
    })
    await flushPromises()

    expect(wrapper.find('[data-testid="guest-inapp-hint"]').exists()).toBe(true)
    await wrapper.find('[data-testid="guest-inapp-copy"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledOnce()

    setGuestLocale('de')
    await flushPromises()
    expect(wrapper.find('h1').text()).toBe(t('guest.inApp.heading'))
    expect(document.documentElement.lang).toBe('de')

    await wrapper.find('[data-testid="guest-inapp-listen"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="guest-talk-view"]').exists()).toBe(true)
  })

  it('shows neutral EndLink when guests are switched off on the server (404)', async () => {
    const wrapper = mountGuest({
      initialCode: SECRET_CODE,
      apiClient: makeApi({
        fetchHealth: vi.fn().mockResolvedValue({ communityName: 'Home', communityIcon: '', guestsOpen: false }),
        createChallenge: vi.fn().mockRejectedValue(new GuestApiError(404, 'NOT_FOUND', 'route not found', 'Not found'))
      }),
      solveFn: vi.fn()
    })
    await flushPromises()
    expect(wrapper.find('[data-testid="guest-end-screen"]').attributes('data-end-kind')).toBe('link')
    expect(wrapper.text()).toContain('This link does not work')
    expect(wrapper.text()).not.toContain('switched off')
  })

  it('supports leave, retry, privacy modal and chat/forum edits through GuestApp', async () => {
    const api = makeApi({ getMe: vi.fn().mockResolvedValueOnce(CHAT_ME).mockResolvedValue(FORUM_ME) })
    const chatApp = mountGuest({ initialCode: SECRET_CODE, apiClient: api, liveFactory: () => createFixtureGuestLive() })
    await flushPromises()
    await chatApp.find('[data-testid="guest-composer-input"]').setValue('Hello chat')
    await chatApp.find('[data-testid="guest-composer"] form').trigger('submit')
    await flushPromises()
    await chatApp.find('[data-testid="guest-leave-button"]').trigger('click')
    await flushPromises()
    expect(chatApp.find('[data-testid="guest-end-screen"]').attributes('data-end-kind')).toBe('left')
    await chatApp.find('[data-testid="guest-end-rejoin"]').trigger('click')
    await flushPromises()
    // Another tab came in meanwhile: that visit is not taken up without asking.
    await chatApp.get('form').trigger('submit')
    await flushPromises()
    expect(chatApp.find('[data-testid="guest-forum-view"]').exists()).toBe(true)
    await chatApp.find('[data-testid="guest-composer-input"]').setValue('Hello forum')
    await chatApp.find('[data-testid="guest-composer"] form').trigger('submit')
    await flushPromises()
    expect(chatApp.text()).toContain('Hello forum')

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ operator_name: 'Studio' }), { status: 200 })))
    const doorApp = mountGuest({ initialCode: SECRET_CODE, apiClient: makeApi(), solveFn: vi.fn().mockResolvedValue([1]) })
    await flushPromises()
    await doorApp.find('[data-testid="guest-privacy-link"]').trigger('click')
    await vi.waitFor(() => expect(doorApp.find('[role="dialog"]').exists()).toBe(true), { timeout: 5000 })
    await doorApp.find('[role="dialog"] button.btn-primary').trigger('click')
    await flushPromises()
    expect(doorApp.find('[role="dialog"]').exists()).toBe(false)
    vi.unstubAllGlobals()
  })

  it('ends the visit when the socket drops and the server no longer knows it', async () => {
    const live = createFixtureGuestLive()
    const getMe = vi.fn().mockResolvedValueOnce(CHAT_ME).mockResolvedValueOnce(CHAT_ME).mockResolvedValue(null)
    const w = mountGuest({ initialCode: SECRET_CODE, apiClient: makeApi({ getMe }), liveFactory: () => live })
    await flushPromises()

    live.setStatus('reconnecting')
    await flushPromises()
    expect(w.text()).toContain(t('guest.chat.reconnecting'))

    live.setStatus('reconnecting')
    await flushPromises()
    expect(w.text()).toContain(t('guest.end.over.heading'))
  })

  it('takes the composer away without a seat and gives it back after joining again', async () => {
    const live = createFixtureGuestLive([{ type: 'voice_snapshot', payload: { participants: [] } }])
    const w = mountGuest({
      initialCode: SECRET_CODE,
      apiClient: makeApi({ getMe: vi.fn().mockResolvedValue(TALK_ME) }),
      liveFactory: () => live,
      callFactory: () => createFixtureGuestCall({ micState: 'granted', muted: false })
    })
    await flushPromises()
    expect(w.find('input').exists()).toBe(true)

    live.push({ type: 'voice_kicked', payload: { reason: 'voice_taken_over' } })
    await flushPromises()
    expect(w.find('input').exists()).toBe(false)
    expect(w.text()).toContain(t('guest.talk.seatElsewhere'))

    await w.get('[data-testid="guest-rejoin-button"]').trigger('click')
    await flushPromises()
    expect(w.find('input').exists()).toBe(true)
    expect(w.find('[data-testid="guest-seat-lost"]').exists()).toBe(false)
  })

  it('waits at a link that asks, and lets the guest give up', async () => {
    const api = makeApi({
      checkLink: vi.fn().mockResolvedValue({ valid: true, ask: true, ticket: 't1' }),
      enter: vi.fn().mockResolvedValue({ wait: 'w1', state: 'waiting' }),
      askAgain: vi.fn().mockResolvedValue({ state: 'waiting' })
    })
    const w = mountGuest({ initialCode: SECRET_CODE, apiClient: api, solveFn: vi.fn().mockResolvedValue([1]) })
    await flushPromises()
    await w.get('[data-testid="guest-name-input"]').setValue('Max')
    await w.get('[data-testid="guest-accept-checkbox"]').setValue(true)
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('[data-testid="guest-wait"]').text()).toContain(t('guest.wait.heading'))

    await w.get('[data-testid="guest-wait-cancel"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="guest-wait"]').exists()).toBe(false)
    expect((w.get('[data-testid="guest-name-input"]').element as HTMLInputElement).value).toBe('Max')
  })

  it.each([
    ['talk', TALK_ME, 'guest.member.backTalk', `/v/${TALK_ME.channel_id}`],
    ['chat', CHAT_ME, 'guest.member.backChat', `/c/${CHAT_ME.channel_id}`],
    ['post', FORUM_ME, 'guest.member.backPost', `/c/${FORUM_ME.channel_id}/t/${POST_ID}`]
  ] as const)('goes from guest to member in a %s, and back to the same place', async (_scope, me, back, path) => {
    const onSignIn = vi.fn()
    const live = createFixtureGuestLive([{ type: 'voice_snapshot', payload: { participants: [] } }])
    const api = makeApi({ getMe: vi.fn().mockResolvedValue(me) })
    const w = mountGuest({ initialCode: SECRET_CODE, apiClient: api, liveFactory: () => live, callFactory: () => createFixtureGuestCall({ micState: 'granted', muted: false }), onSignIn })
    await flushPromises()
    await w.get('[data-testid="guest-ask-member"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="guest-asked"]').text()).toBe(t('guest.member.asked'))

    // Somebody allows it: the page finds out by itself (useGuestMembership.test.ts); here it is there from the start.
    w.unmount()
    vi.mocked(api.getMe).mockResolvedValue({ ...me, membership: 'allowed' })
    const next = mountGuest({ initialCode: SECRET_CODE, apiClient: api, liveFactory: () => live, callFactory: () => createFixtureGuestCall({ micState: 'granted', muted: false }), onSignIn })
    await flushPromises()
    await next.get('[data-testid="guest-not-now"]').trigger('click')
    expect(next.find('[data-testid="guest-not-now"]').exists()).toBe(false)
    const left = live.leaveTalkCount
    await next.get('[data-testid="guest-become-member"]').trigger('click')
    await next.get('[data-testid="guest-signup-stay"]').trigger('click')
    await next.get('[data-testid="guest-become-member"]').trigger('click')
    // The visit goes on behind the form.
    expect(live.leaveTalkCount).toBe(left)
    expect((next.get('[data-testid="guest-signup-username"]').element as HTMLInputElement).value).toBe('max')
    await next.get('[data-testid="guest-signup-username"]').setValue('max_from_rome')
    await next.get('[data-testid="guest-signup-password"]').setValue('long-enough-1')
    await next.get('form').trigger('submit')
    // The server ends the visit before its answer to the form is there.
    live.push({ type: 'guest_state', payload: { can_write: false, can_react: false, can_speak: false, ended: 'signed_up' } })
    await flushPromises()
    expect(api.signUp).toHaveBeenCalledWith('max_from_rome', 'long-enough-1')
    expect(onSignIn).not.toHaveBeenCalled()
    expect(next.get('[data-testid="guest-member-done"]').text()).toContain('Lantern Fox Studio')
    expect(next.get('[data-testid="guest-member-back"]').text()).toBe(t(back))
    await next.get('[data-testid="guest-member-back"]').trigger('click')
    await vi.waitFor(() => expect(onSignIn).toHaveBeenCalledWith(path))
    // Back in the Talk they are heard as before: the next page finds how their sound was.
    window.dispatchEvent(new Event('pagehide'))
    if (me === TALK_ME) expect(JSON.parse(sessionStorage.getItem('mnema.voice.session') ?? 'null')).toMatchObject({ channelId: me.channel_id, user: me.id, muted: false })
  })
})
