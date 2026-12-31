import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import GuestDoor from './GuestDoor.vue'
import GuestEndScreen from './GuestEndScreen.vue'
import GuestMessageRow from './GuestMessageRow.vue'
import GuestMessageText from './GuestMessageText.vue'
import GuestMessageFeed from './GuestMessageFeed.vue'
import { fakeLayout } from '../../shared/composables/useStayAtEnd.fixture'
import GuestComposer from './GuestComposer.vue'
import GuestAvatar from './GuestAvatar.vue'
import GuestMicPrompt from './GuestMicPrompt.vue'
import GuestInAppHint from './GuestInAppHint.vue'
import GuestChatView from './GuestChatView.vue'
import GuestForumView from './GuestForumView.vue'
import GuestTalkView from './GuestTalkView.vue'
import GuestLegalHost from './GuestLegalHost.vue'
import { guestI18nPlugin, setGuestLocale } from '../lib/guestI18n'
import { tooltip } from '../../directives/tooltip'
import type { GuestMe, GuestchatMessage } from '../../types/rest'

const globalOpts = { plugins: [guestI18nPlugin], directives: { tooltip } }
const wrappers: VueWrapper[] = []
function track<T extends VueWrapper>(w: T): T { wrappers.push(w); return w }

const CHAT_ME: GuestMe = {
  id: 'u-me',
  name: 'Max',
  membership: 'none',
  place: { scope: 'chat', name: 'playtests' },
  channel_id: 'ch-1',
  can_write: true,
  can_react: true,
  can_speak: false,
  entered_at: '2026-12-25T10:00:00Z',
  ends_at: '2026-12-25T22:00:00Z'
}

const POST_ID = '44444444-4444-4444-4444-444444444444'
const FORUM_ME: GuestMe = {
  ...CHAT_ME,
  place: { scope: 'post', name: 'design', title: 'Which cave?' },
  post_id: POST_ID
}

const TALK_ME: GuestMe = {
  ...CHAT_ME,
  place: { scope: 'talk', name: 'Game night' },
  can_speak: true
}

function makeMsg(id: string, own = false, extra: Partial<GuestchatMessage> = {}): GuestchatMessage {
  return {
    id,
    author: { id: own ? 'u-me' : 'u-anna', name: own ? 'Max' : 'Anna', is_guest: own, is_bot: false },
    text: 'Message ' + id,
    created_at: '2026-12-25T10:00:00Z',
    is_edited: false,
    files: [],
    reactions: [{ emoji: '👍', count: 1, mine: own }],
    for_you: false,
    ...extra
  }
}

beforeEach(() => { setGuestLocale('en') })
afterEach(() => {
  while (wrappers.length) wrappers.pop()?.unmount()
  vi.unstubAllGlobals()
})

describe('GuestDoor, GuestEndScreen, GuestMicPrompt, GuestInAppHint and GuestLegalHost', () => {
  it('renders GuestDoor across scopes, privacy link and sign-in', async () => {
    const w = track(mount(GuestDoor, {
      props: {
        communityName: 'Lantern Fox',
        checkStatus: 'ready',
        checkAnswer: { valid: true, state: 'open', people: 3, place: { scope: 'talk', name: 'Lounge' }, rules: { version: 1, text: '1. Be kind.' }, ticket: 't' },
        name: 'Max',
        accepted: false,
        entering: false,
        errorMsg: ''
      },
      global: globalOpts
    }))
    expect(w.find('[data-testid="guest-door-initial"]').text()).toBe('M')
    await w.find('[data-testid="guest-door-signin"]').trigger('click')
    await w.find('[data-testid="guest-door-signin-desktop"]').trigger('click')
    expect(w.emitted('signIn')).toHaveLength(2)


    await w.setProps({ checkAnswer: { valid: true, state: 'open', place: { scope: 'chat', name: 'general' }, ticket: 't' }, errorMsg: 'Name needed' })
    expect(w.find('[data-testid="guest-door-error"]').text()).toBe('Name needed')
    await w.setProps({ checkAnswer: { valid: true, state: 'open', place: { scope: 'post', name: 'forum', title: 'Trip' }, ticket: 't' } })
    await w.setProps({ checkAnswer: { valid: true, ask: true, ticket: 't' }, checkStatus: 'checking', entering: true })
    await w.find('[data-testid="guest-privacy-link"]').trigger('click')
    expect(w.emitted('openPrivacy')).toHaveLength(1)
  })

  it.each(['talk', 'chat'] as const)('says after a removal that a member can let them in again, not that the link is dead (%s)', scope => {
    setGuestLocale('en')
    const text = track(mount(GuestEndScreen, { props: { kind: 'removed', scope }, global: globalOpts })).text()
    expect(text).toContain('If you open the link again, a member can let you back in.')
    expect(text).not.toContain('Someone')
  })

  it('asks at the door with the earlier name and two ways, by click or Enter', async () => {
    setGuestLocale('en')
    const w = track(mount(GuestDoor, {
      props: { communityName: 'Fox', checkStatus: 'checking', checkAnswer: null, name: '', accepted: false, entering: false, errorMsg: '', resume: CHAT_ME },
      global: globalOpts
    }))
    expect(w.text()).toContain('Your visit to “playtests” is still running.')
    expect(w.find('[data-testid="guest-name-input"]').exists()).toBe(false)
    expect(w.find('[data-testid="guest-accept-checkbox"]').exists()).toBe(false)
    expect(w.find('[data-testid="guest-pow-status"]').exists()).toBe(false)
    const goOn = w.get('[data-testid="guest-resume-continue"]')
    expect(goOn.text()).toBe('Continue as Max')
    expect(goOn.attributes('type')).toBe('submit')
    await w.get('form').trigger('submit')
    expect(w.emitted('continue')).toHaveLength(1)
    expect(w.emitted('submit')).toBeUndefined()
    const anew = w.get('[data-testid="guest-resume-new"]')
    expect(anew.text()).toBe('Start new')
    await anew.trigger('click')
    expect(w.emitted('startNew')).toHaveLength(1)
  })

  it('handles all GuestEndScreen variants, GuestMicPrompt and GuestInAppHint copy failure', async () => {
    for (const kind of ['link', 'full', 'empty', 'removed', 'link_closed', 'left', 'time_over', 'nobody_here', 'over'] as const) {
      const w = track(mount(GuestEndScreen, { props: { kind, scope: 'chat' }, global: globalOpts }))
      expect(w.find('h1').text().length).toBeGreaterThan(2)
      if (kind === 'full') {
        expect(w.find('[data-testid="guest-end-signin"]').exists()).toBe(false)
      } else {
        await w.find('[data-testid="guest-end-signin"]').trigger('click')
        expect(w.emitted('signIn')).toHaveLength(1)
      }
      if (w.find('[data-testid="guest-end-retry"]').exists()) await w.find('[data-testid="guest-end-retry"]').trigger('click')
      if (w.find('[data-testid="guest-end-rejoin"]').exists()) await w.find('[data-testid="guest-end-rejoin"]').trigger('click')
    }

    const mic = track(mount(GuestMicPrompt, { props: { micState: 'denied' }, global: globalOpts }))
    expect(mic.text()).toContain('blocked')
    await mic.find('[data-testid="guest-mic-allow"]').trigger('click')
    await mic.find('[data-testid="guest-mic-listen"]').trigger('click')
    expect(mic.emitted('allow')).toHaveLength(1)
    expect(mic.emitted('listenOnly')).toHaveLength(1)

    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('nope')) }, configurable: true })
    const inApp = track(mount(GuestInAppHint, { global: globalOpts }))
    await inApp.find('[data-testid="guest-inapp-copy"]').trigger('click')
    await flushPromises()
    expect(inApp.find('[data-testid="guest-inapp-status"]').text()).toContain('address bar')
  })

  it('loads LegalModal lazily via GuestLegalHost and closes cleanly', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ operator_name: 'Studio' }), { status: 200 })))
    const legal = track(mount(GuestLegalHost, { global: globalOpts }))
    await vi.waitFor(() => expect(legal.find('[role="dialog"]').exists()).toBe(true), { timeout: 5000 })
    setGuestLocale('de')
    await flushPromises()
    await legal.find('button.btn-primary').trigger('click')
    expect(legal.emitted('close')).toHaveLength(1)
  })
})

describe('GuestChatView, GuestForumView, GuestTalkView, GuestMessageRow, GuestMessageFeed and GuestComposer', () => {
  it('exercises GuestMessageText, GuestMessageRow edit/delete/react cancel paths and GuestAvatar', async () => {
    const textWrap = track(mount(GuestMessageText, {
      props: { text: '**bold** *it* ~~no~~ `x` <:hi:11111111-2222-3333-4444-555555555555> https://example.com' },
      global: globalOpts
    }))
    expect(textWrap.find('a').attributes('rel')).toBe('noopener noreferrer')

    const ownMsg = makeMsg('m-own', true, {
      is_edited: true,
      for_you: true,
      quote: { id: 'm0', author: { id: 'u-anna', name: 'Anna', is_guest: false, is_bot: false }, text: 'Earlier' },
      files: [
        { id: 'f1', name: 'pic.png', mime_type: 'image/png', size_bytes: 100, url: '/api/guest/media/f1' },
        { id: 'f2', name: 'doc.pdf', mime_type: 'application/pdf', size_bytes: 200, url: '/api/guest/media/f2' }
      ]
    })
    const row = track(mount(GuestMessageRow, {
      props: { message: ownMsg, isOwn: true, canWrite: true, canReact: true },
      global: globalOpts
    }))
    await row.find('[data-testid="guest-reaction-pill"]').trigger('click')
    await row.find('[data-testid="guest-msg-react"]').trigger('click')
    await row.find('[data-testid="guest-reaction-picker"]').trigger('keydown', { key: 'Escape' })
    await row.find('[data-testid="guest-msg-edit"]').trigger('click')
    await row.find('[data-testid="guest-edit-cancel"]').trigger('click')
    await row.find('[data-testid="guest-msg-edit"]').trigger('click')
    await row.find('[data-testid="guest-edit-input"]').trigger('keydown', { key: 'Escape' })
    await row.find('[data-testid="guest-msg-delete"]').trigger('click')
    await row.find('[data-testid="guest-delete-confirm"] button.btn-ghost').trigger('click')
    expect(row.find('[data-testid="guest-delete-confirm"]').exists()).toBe(false)

    const avatar = track(mount(GuestAvatar, { props: { id: 'u1', name: 'Anna Vogt', avatarUrl: '/api/guest/media/x', size: 'xl' } }))
    await avatar.find('img').trigger('error')
    expect(avatar.text()).toBe('AV')
  })

  it('keeps a guest who reads at the end there while a message grows, from its beginning', async () => {
    const layout = fakeLayout()
    const feed = track(mount(GuestMessageFeed, {
      props: { messages: [makeMsg('m1'), makeMsg('m2')], ownUserId: 'u-me', canWrite: true, canReact: true, hasMore: false, loadingOlder: false, typingList: [], errorMsg: '' },
      global: globalOpts,
      attachTo: document.body
    }))
    await flushPromises()
    const list = feed.element as HTMLElement
    const page = layout.lay(list, list.querySelector<HTMLElement>(':scope > div')!)
    const [first, last] = page.rows() as [Element, Element]
    page.set(first, 500)
    page.set(last, 400)
    layout.measure()
    page.scrollTo(300)
    page.grow(last, 90)
    expect(page.fromEnd()).toBe(0)
    page.grow(last, 1500)
    expect(list.scrollTop, 'the long text starts at the top of the view').toBe(500)
  })

  it('exercises GuestComposer read-only/locked/cancel-reply/failed-send and GuestMessageFeed states', async () => {
    const comp = track(mount(GuestComposer, {
      props: { placeholder: 'Message', canWrite: true, locked: false, sending: false, replyTo: makeMsg('m1') },
      global: globalOpts
    }))
    await comp.find('[data-testid="guest-reply-cancel"]').trigger('click')
    expect(comp.emitted('cancelReply')).toHaveLength(1)
    await comp.find('[data-testid="guest-composer-input"]').setValue('Keep me')
    expect(comp.emitted('typing')).toHaveLength(1)
    await comp.find('form').trigger('submit')
    const [, done] = comp.emitted('send')![0] as [string, (ok: boolean) => void]
    done(false)
    await flushPromises()
    expect((comp.find('[data-testid="guest-composer-input"]').element as HTMLInputElement).value).toBe('Keep me')

    await comp.setProps({ canWrite: false, locked: true })
    expect(comp.find('[data-testid="guest-readonly-notice"]').text()).toContain('locked')
    await comp.setProps({ canWrite: false, locked: false })
    expect(comp.find('[data-testid="guest-readonly-notice"]').text()).toContain('read')

    const feed = track(mount(GuestMessageFeed, {
      props: {
        messages: [makeMsg('m1', true)],
        ownUserId: 'u-me',
        canWrite: true,
        canReact: true,
        hasMore: true,
        loadingOlder: false,
        showArrivalDivider: true,
        typingList: ['Anna'],
        errorMsg: 'Send failed'
      },
      global: globalOpts
    }))
    expect(feed.find('[data-testid="guest-typing"]').text()).toContain('Anna')
    expect(feed.find('[data-testid="guest-chat-error"]').text()).toBe('Send failed')
    await feed.find('[data-testid="guest-load-older"]').trigger('click')
    expect(feed.emitted('loadOlder')).toHaveLength(1)
  })

  it('wires all user actions in GuestChatView and GuestForumView', async () => {
    const mOwn = makeMsg('m-own', true)
    const chat = track(mount(GuestChatView, {
      props: {
        me: CHAT_ME, messages: [mOwn], canWrite: true, canReact: true, locked: false,
        hasMore: true, loadingOlder: false, sending: false, replyTo: mOwn,
        typingList: [], errorMsg: '', liveStatus: 'reconnecting'
      },
      global: globalOpts
    }))
    expect(chat.find('[data-testid="guest-reconnecting"]').exists()).toBe(true)
    await chat.find('[data-testid="guest-leave-button"]').trigger('click')
    await chat.find('[data-testid="guest-load-older"]').trigger('click')
    await chat.find('[data-testid="guest-reply-cancel"]').trigger('click')
    await chat.find('[data-testid="guest-msg-reply"]').trigger('click')
    await chat.find('[data-testid="guest-reaction-pill"]').trigger('click')
    await chat.find('[data-testid="guest-msg-edit"]').trigger('click')
    await chat.find('[data-testid="guest-edit-input"]').setValue('Edited chat')
    await chat.find('[data-testid="guest-edit-input"]').element.closest('form')?.dispatchEvent(new Event('submit'))
    await chat.find('[data-testid="guest-msg-delete"]').trigger('click')
    await chat.find('[data-testid="guest-delete-yes"]').trigger('click')
    await chat.find('[data-testid="guest-composer-input"]').setValue('Hi chat')
    await chat.find('[data-testid="guest-composer"] form').trigger('submit')
    expect(chat.emitted('leave')).toHaveLength(1)
    expect(chat.emitted('edit')).toHaveLength(1)
    expect(chat.emitted('delete')).toHaveLength(1)
    expect(chat.emitted('send')).toHaveLength(1)

    const rootMsg = makeMsg(POST_ID, false, {
      files: [
        { id: 'f1', name: 'img.png', mime_type: 'image/png', size_bytes: 10, url: '/api/guest/media/f1' },
        { id: 'f2', name: 'f.txt', mime_type: 'text/plain', size_bytes: 10, url: '/api/guest/media/f2' }
      ]
    })
    const forum = track(mount(GuestForumView, {
      props: {
        me: FORUM_ME, messages: [rootMsg, mOwn], canWrite: true, canReact: true, locked: false,
        hasMore: true, loadingOlder: false, sending: false, replyTo: mOwn,
        errorMsg: 'err', liveStatus: 'reconnecting'
      },
      global: globalOpts
    }))
    await forum.find('[data-testid="guest-forum-react"]').trigger('click')
    await forum.find('[data-testid="guest-forum-post"] button[aria-label="👍"]').trigger('click')
    await forum.find('[data-testid="guest-forum-post"] button[aria-pressed]').trigger('click')
    await forum.find('[data-testid="guest-leave-button"]').trigger('click')
    await forum.find('[data-testid="guest-reply-cancel"]').trigger('click')
    await forum.find('[data-testid="guest-msg-reply"]').trigger('click')
    await forum.find('[data-testid="guest-msg-edit"]').trigger('click')
    await forum.find('[data-testid="guest-edit-input"]').setValue('Edited reply')
    await forum.find('[data-testid="guest-edit-input"]').element.closest('form')?.dispatchEvent(new Event('submit'))
    await forum.find('[data-testid="guest-msg-delete"]').trigger('click')
    await forum.find('[data-testid="guest-delete-yes"]').trigger('click')
    await forum.find('[data-testid="guest-composer-input"]').setValue('Forum reply')
    await forum.find('[data-testid="guest-composer"] form').trigger('submit')
    expect(forum.emitted('react')).toBeTruthy()
    expect(forum.emitted('edit')).toHaveLength(1)
    expect(forum.emitted('delete')).toHaveLength(1)
    expect(forum.emitted('send')).toHaveLength(1)
  })

  it('lets every heading that can be cut be read in full', () => {
    const chat = { messages: [], canWrite: false, canReact: false, hasMore: false, loadingOlder: false, sending: false, replyTo: null, errorMsg: '', liveStatus: 'live' }
    const forum = track(mount(GuestForumView, { props: { ...chat, me: FORUM_ME, locked: false } as never, global: globalOpts }))
    const text = track(mount(GuestChatView, { props: { ...chat, me: FORUM_ME, typingList: [] } as never, global: globalOpts }))
    const talk = track(mount(GuestTalkView, {
      props: { ...chat, me: TALK_ME, communityName: 'Lantern Fox', participants: [], elapsedLabel: '', micState: 'ready', muted: false, deafened: false, canSpeak: true, voiceNotice: '', soundBlocked: false, seated: true, seatLoss: null, locked: false, typingList: [] } as never,
      global: globalOpts
    }))
    for (const view of [forum, text, talk]) expect(view.get('h1').attributes()).toHaveProperty('data-full-text')
  })

  it('wires all user actions in GuestTalkView on desktop and mobile', async () => {
    const mOwn = makeMsg('m-own', true)
    const talk = track(mount(GuestTalkView, {
      props: {
        me: TALK_ME,
        communityName: 'Lantern Fox',
        participants: [
          { id: 'u-anna', displayName: 'Anna', avatarUrl: '', isGuest: false, muted: true, deafened: true, speaking: true, joinedAt: '' },
          { id: 'u-me', displayName: 'Max', avatarUrl: '', isGuest: true, muted: false, deafened: false, speaking: false, joinedAt: '' }
        ],
        elapsedLabel: '12:48',
        micState: 'listen_only',
        muted: false,
        deafened: false,
        canSpeak: true,
        voiceNotice: '',
        soundBlocked: true,
        seated: true,
        seatLoss: null,
        messages: [mOwn],
        canWrite: true,
        canReact: true,
        locked: false,
        hasMore: true,
        loadingOlder: false,
        sending: false,
        replyTo: mOwn,
        typingList: [],
        errorMsg: '',
        liveStatus: 'reconnecting'
      },
      global: globalOpts
    }))
    expect(talk.find('[data-testid="guest-listen-only-notice"]').exists()).toBe(true)
    await talk.find('[data-testid="guest-talk-chat-toggle"]').trigger('click')
    await talk.find('[data-testid="guest-mute-button"]').trigger('click')
    await talk.find('[data-testid="guest-sound-on"]').trigger('click')
    expect(talk.emitted('resumeSound')).toHaveLength(1)
    await talk.find('[data-testid="guest-deafen-button"]').trigger('click')
    await talk.find('[data-testid="guest-leave-button"]').trigger('click')
    await talk.find('[data-testid="guest-mute-button-mobile"]').trigger('click')
    await talk.find('[data-testid="guest-deafen-button-mobile"]').trigger('click')
    await talk.find('[data-testid="guest-leave-button-mobile"]').trigger('click')
    expect(talk.emitted('toggleMute')).toHaveLength(2)
    expect(talk.emitted('toggleDeafen')).toHaveLength(2)
    expect(talk.emitted('leave')).toHaveLength(2)
  })
})
