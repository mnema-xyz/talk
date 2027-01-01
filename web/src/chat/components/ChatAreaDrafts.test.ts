import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { setLocale } from '../../i18n'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import ChatArea from './ChatArea.vue'
import ReplyComposerBar from './ReplyComposerBar.vue'
import ComposerLeadTools from './ComposerLeadTools.vue'
import FileDropOverlay from './FileDropOverlay.vue'
import { useChatStore } from '../../stores/chat'
import { useAuthStore } from '../../stores/auth'
import { getDraft, channelDraftKey, beginDraftSession, clearAllDrafts, DRAFT_SESSION_KEY } from '../lib/drafts'
import { currentRoute, parseRoute } from '../../shared/lib/router'
import { dmFixture, dmMemberFixture } from '../../dm.fixture'
import { useOnboardingStore } from '../../stores/onboarding'
import { useToastStore } from '../../stores/toast'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { itemsOf } from '../composables/attachmentTrayState'
import { channelFixture, messageFixture, onboardingStateFixture, userFixture } from '../../test-fixtures.fixture'

enableAutoUnmount(afterEach)

const general = channelFixture({ id: 'ch1', name: 'lobby', type: 'text' })
const random = channelFixture({ id: 'ch2', name: 'zufall', type: 'text' })

function open() {
  return mount(ChatArea, { attachTo: document.body })
}

const box = (view: ReturnType<typeof open>) => view.get('textarea')

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  useAuthStore().user = userFixture({ id: 'me', role: 'admin' })
  useOnboardingStore().state = onboardingStateFixture({ dismissed_tips: ['search', 'mention', 'talk'] })
  const chat = useChatStore()
  chat.uncategorized = [general, random]
  chat.activeChannel = general
  chat.members = [userFixture({ id: 'u2', username: 'anna', display_name: 'Anna' })]
  chat.messages = [messageFixture({ id: 'm1', channel_id: 'ch1', user_id: 'u2', username: 'anna', display_name: 'Anna', attachments: [], reactions: [] })]
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
})
afterEach(() => {
  currentRoute.value = parseRoute('/')
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('drafts per channel', () => {
  it('keeps the unsent text of each channel while another is open and after a reload', async () => {
    const chat = useChatStore()
    const view = open()
    await box(view).setValue('half a thought')
    chat.activeChannel = random
    await nextTick()
    expect(box(view).element.value).toBe('')
    await box(view).setValue('other channel')
    chat.activeChannel = general
    await nextTick()
    expect(box(view).element.value).toBe('half a thought')

    vi.advanceTimersByTime(500)
    view.unmount()
    const reloaded = open()
    expect(box(reloaded).element.value).toBe('half a thought')
    chat.activeChannel = random
    await nextTick()
    expect(box(reloaded).element.value).toBe('other channel')
  })

  it('restores the reply target with the text', async () => {
    const chat = useChatStore()
    const view = open()
    await view.get('[data-msg-id=m1]').trigger('keydown', { key: 'r' })
    expect(view.findComponent(ReplyComposerBar).text()).toContain('Anna')
    await box(view).setValue('answer')

    chat.activeChannel = random
    await nextTick()
    expect(view.findComponent(ReplyComposerBar).exists()).toBe(false)

    chat.activeChannel = general
    await nextTick()
    expect(box(view).element.value).toBe('answer')
    expect(view.findComponent(ReplyComposerBar).text()).toContain('Anna')
  })

  it('leaves the composer of the channel now open alone when a send resolves after a switch', async () => {
    const chat = useChatStore()
    let finish!: (message: null) => void
    vi.spyOn(chat, 'sendMessage').mockImplementation(() => new Promise<null>(resolve => { finish = resolve }))
    const view = open()
    await box(view).setValue('sent text')
    await box(view).trigger('keydown', { key: 'Enter' })

    chat.activeChannel = random
    await nextTick()
    await box(view).setValue('typing in b')

    finish(null)
    for (let i = 0; i < 5; i++) await nextTick()
    expect(box(view).element.value).toBe('typing in b')
    expect(getDraft('me', channelDraftKey('ch1'))).toBeNull()

    vi.advanceTimersByTime(500)
    expect(getDraft('me', channelDraftKey('ch2'))?.text).toBe('typing in b')
  })
})

// The page shows its first channel until it knows the conversation its address names.
describe('text typed before the page is where its address leads', () => {
  const dm = dmFixture({ id: 'dm1', members: [dmMemberFixture(1, { id: 'me' }), dmMemberFixture(2, { id: 'u2', username: 'anna' })] })

  function openOn(path: string) {
    currentRoute.value = parseRoute(path)
    const chat = useChatStore()
    const send = vi.spyOn(chat, 'sendMessage').mockResolvedValue(null)
    // A page that loads has no channel at first.
    chat.activeChannel = null
    const view = open()
    chat.activeChannel = general
    return { chat, send, view }
  }

  async function typeAndEnter(view: ReturnType<typeof open>, text: string) {
    await box(view).setValue(text)
    await box(view).trigger('keydown', { key: 'Enter' })
    vi.advanceTimersByTime(500)
  }

  // A notification and an old link name a conversation by its id, like a channel.
  it.each(['/dm/anna', '/c/dm1'])('waits for the conversation behind %s, and is neither sent to the first channel nor kept there', async path => {
    const { chat, send, view } = openOn(path)
    await typeAndEnter(view, 'for Anna only')
    expect(send).not.toHaveBeenCalled()
    expect(getDraft('me', channelDraftKey('ch1'))).toBeNull()

    chat.dms = [dm]
    chat.activeChannel = channelFixture({ id: 'dm1', name: '', type: 'text' })
    await nextTick()
    expect(box(view).element.value).toBe('for Anna only')
    vi.advanceTimersByTime(500)
    expect(getDraft('me', channelDraftKey('dm1'))?.text).toBe('for Anna only')
    expect(getDraft('me', channelDraftKey('ch1'))).toBeNull()
  })

  it('takes files, commands, polls, rounds, scheduling and the typing notice along: none has the first channel as its place', async () => {
    useServerFeaturesStore().list = ['messages.scheduled', 'messages.rounds', 'dm']
    const { chat, view } = openOn('/dm/anna')
    const typing = vi.spyOn(chat, 'sendTyping').mockImplementation(() => {})
    const drop = () => view.getComponent(FileDropOverlay).vm.$emit('files', [new File(['x'], 'private.txt', { type: 'text/plain' })])
    const asked = () => vi.mocked(fetch).mock.calls.map(call => String(call[0])).filter(url => url.includes('/ch1/commands'))
    const later = () => view.get('[data-testid="send-later-button"]').attributes('disabled')

    drop()
    await box(view).setValue('/')
    await box(view).setValue('for Anna only')
    expect(itemsOf('ch1')).toHaveLength(0)
    expect(asked()).toEqual([])
    expect(typing).not.toHaveBeenCalled()
    expect(later()).toBeDefined()
    expect(view.getComponent(ComposerLeadTools).props()).toMatchObject({ sending: true, rounds: false })
    expect(view.get('[data-testid="poll-button"]').attributes('disabled')).toBeDefined()

    chat.dms = [dm]
    chat.activeChannel = channelFixture({ id: 'dm1', name: '', type: 'text' })
    await nextTick()
    // The file dropped while waiting is here now; a message with a file cannot be scheduled.
    expect(itemsOf('dm1').splice(0).map(i => i.file.name)).toEqual(['private.txt'])
    await nextTick()
    expect(later()).toBeUndefined()
    expect(view.get('[data-testid="poll-button"]').attributes('disabled')).toBeUndefined()
    drop()
    await box(view).setValue('for Anna only!')
    expect(itemsOf('ch1')).toHaveLength(0)
    expect(itemsOf('dm1').map(i => i.file.name)).toEqual(['private.txt'])
    expect(typing.mock.calls).toEqual([['dm1']])
  })

  it('keeps a pasted and a dropped file until the conversation is there, and stages both for it', async () => {
    const { chat, view } = openOn('/dm/anna')
    await box(view).trigger('paste', { clipboardData: { files: [new File(['p'], 'pasted.png', { type: 'image/png' })], items: [], getData: () => '' } })
    view.getComponent(FileDropOverlay).vm.$emit('files', [new File(['d'], 'dropped.txt', { type: 'text/plain' })])
    expect(itemsOf('ch1')).toHaveLength(0)

    chat.dms = [dm]
    chat.activeChannel = channelFixture({ id: 'dm1', name: '', type: 'text' })
    await nextTick()
    expect(itemsOf('dm1').map(i => i.file.name)).toEqual(['pasted.png', 'dropped.txt'])
    expect(itemsOf('ch1')).toHaveLength(0)
  })

  it('does not hand a file kept while waiting to another account', async () => {
    const { chat, view } = openOn('/dm/anna')
    view.getComponent(FileDropOverlay).vm.$emit('files', [new File(['x'], 'mine.txt', { type: 'text/plain' })])
    useAuthStore().user = userFixture({ id: 'other' })
    chat.dms = [dm]
    chat.activeChannel = channelFixture({ id: 'dm1', name: '', type: 'text' })
    await nextTick()
    expect(itemsOf('dm1')).toHaveLength(0)
  })

  it('says after a second that the field is not ready yet, and stops saying it once the conversation is there', async () => {
    setLocale('en')
    onTestFinished(() => { setLocale('de') })
    const { chat, view } = openOn('/dm/anna')
    const line = () => view.get('[data-testid="typing-indicator"]').text()
    await vi.advanceTimersByTimeAsync(999)
    expect(line()).toBe('')
    await vi.advanceTimersByTimeAsync(1)
    expect(line()).toBe('Not ready yet.')

    chat.dms = [dm]
    chat.activeChannel = channelFixture({ id: 'dm1', name: '', type: 'text' })
    await nextTick()
    expect(line()).toBe('')
  })

  const notices = () => useToastStore().toasts.map(toast => toast.detail)
  const dropFile = (view: ReturnType<typeof open>, name: string) => view.getComponent(FileDropOverlay).vm.$emit('files', [new File(['x'], name, { type: 'text/plain' })])

  it('stages no file kept while waiting in another place than the address named, and says so', async () => {
    const { view } = openOn('/dm/anna')
    await box(view).setValue('with the plan')
    dropFile(view, 'plan.txt')
    currentRoute.value = parseRoute('/c/ch1')
    await nextTick()
    expect(itemsOf('ch1')).toHaveLength(0)
    expect(notices()).toEqual(['with the plan\nplan.txt'])
  })

  it('says what was not sent when the chat leaves the screen before it got there', async () => {
    const { view } = openOn('/dm/anna')
    await box(view).setValue('x'.repeat(301))
    view.unmount()
    expect(notices()).toEqual([`${'x'.repeat(300)}…`])
  })

  it('shows another account nothing of what was typed while waiting', async () => {
    const { view } = openOn('/dm/anna')
    await box(view).setValue('for Anna only')
    useAuthStore().user = userFixture({ id: 'other' })
    view.unmount()
    expect(notices()).toEqual([])
  })

  it('does not hand a file kept while waiting to another account that may open the same channel', async () => {
    const { chat, view } = openOn('/c/ch2')
    dropFile(view, 'mine.txt')
    useAuthStore().user = userFixture({ id: 'other', role: 'admin' })
    chat.activeChannel = random
    await nextTick()
    expect(box(view).attributes('disabled')).toBeUndefined()
    expect(itemsOf('ch2')).toHaveLength(0)
  })

  // Another account signed in in a second tab; this one has not changed to it yet.
  function replacedElsewhere() {
    localStorage.setItem(DRAFT_SESSION_KEY, 'other:1')
    onTestFinished(clearAllDrafts)
  }

  it('names words and a file to their author, and hands on neither, when another sign-in came while the page opened', async () => {
    beginDraftSession('me')
    const { chat, send, view } = openOn('/c/ch2')
    await box(view).setValue('words of mine')
    dropFile(view, 'mine.txt')
    replacedElsewhere()
    chat.activeChannel = random
    await nextTick()
    await box(view).trigger('keydown', { key: 'Enter' })
    expect(useToastStore().toasts.map(toast => toast.detail)).toContain('words of mine\nmine.txt')
    expect(box(view).element.value).toBe('')
    expect(itemsOf('ch2')).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
  })

  it('posts nothing for a tab whose sign-in another one replaced, says so, and keeps the words', async () => {
    setLocale('en')
    onTestFinished(() => { setLocale('de') })
    beginDraftSession('me')
    const { send, view } = openOn('/c/ch1')
    replacedElsewhere()
    await typeAndEnter(view, 'still mine')
    expect(send).not.toHaveBeenCalled()
    expect(box(view).element.value).toBe('still mine')
    expect(useToastStore().toasts.map(toast => toast.text)).toContain('Not sent: you’re no longer signed in here. Reload the page.')
  })

  // What can happen to the stored sign-in of a member who is the same one all along.
  // A stand-in for the global: a spy on Storage.prototype does not reach the test window's storage.
  function failing(call: 'getItem' | 'setItem') {
    const real = window.localStorage
    const answer = <T>(name: string, key: string, then: () => T): T => {
      if (name === call && key === DRAFT_SESSION_KEY) throw new Error('blocked')
      return then()
    }
    vi.stubGlobal('localStorage', {
      get length() { return real.length },
      key: (i: number) => real.key(i),
      getItem: (k: string) => answer('getItem', k, () => real.getItem(k)),
      setItem: (k: string, v: string) => answer('setItem', k, () => real.setItem(k, v)),
      removeItem: (k: string) => real.removeItem(k),
      clear: () => real.clear()
    })
  }
  const full = () => failing('setItem')
  it.each([
    ['whose full browser storage took no sign-in', () => { full(); beginDraftSession('me') }],
    ['whose full browser storage still held the sign-in of the account before', () => { localStorage.setItem(DRAFT_SESSION_KEY, 'other:1'); full(); beginDraftSession('me') }],
    ['whose browser storage was cleared under the open page', () => { beginDraftSession('me'); localStorage.clear() }],
    ['who signed out and in again in a second tab', () => { beginDraftSession('me'); localStorage.setItem(DRAFT_SESSION_KEY, 'me:2') }],
    ['whose browser storage cannot be read', () => { beginDraftSession('me'); failing('getItem') }]
  ])('sends for a member %s', async (_, happens) => {
    onTestFinished(() => { vi.unstubAllGlobals(); clearAllDrafts() })
    const { send, view } = openOn('/c/ch1')
    happens()
    await typeAndEnter(view, 'still me')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('keeps words and a file for the member who signed out and in again in a second tab while the page opened', async () => {
    onTestFinished(clearAllDrafts)
    beginDraftSession('me')
    const { chat, view } = openOn('/c/ch2')
    await box(view).setValue('words of mine')
    dropFile(view, 'mine.txt')
    localStorage.setItem(DRAFT_SESSION_KEY, 'me:2')
    chat.activeChannel = random
    await nextTick()
    expect(box(view).element.value).toBe('words of mine')
    expect(itemsOf('ch2')).toHaveLength(1)
  })

  it('does not open the own last message of the first channel for editing with arrow up', async () => {
    const { chat, view } = openOn('/dm/anna')
    chat.messages = [messageFixture({ id: 'mine', channel_id: 'ch1', user_id: 'me', username: 'me', content: 'mine', attachments: [], reactions: [] })]
    await nextTick()
    await box(view).trigger('keydown', { key: 'ArrowUp' })
    expect(view.findAll('textarea')).toHaveLength(1)
    currentRoute.value = parseRoute('/c/ch1')
    await nextTick()
    await box(view).trigger('keydown', { key: 'ArrowUp' })
    expect(view.findAll('textarea')).toHaveLength(2)
  })

  it('is not sent to the first channel when the address names a Talk that is gone', async () => {
    const { send, view } = openOn('/v/gone/chat')
    await typeAndEnter(view, 'for the Talk')
    expect(send).not.toHaveBeenCalled()
  })

  it('does not hold back a member who opened a conversation while the address still names a forum', async () => {
    currentRoute.value = parseRoute('/c/a-forum')
    const chat = useChatStore()
    const send = vi.spyOn(chat, 'sendMessage').mockResolvedValue(null)
    chat.dms = [dm]
    chat.activeChannel = channelFixture({ id: 'dm1', name: '', type: 'text' })
    const view = open()
    await typeAndEnter(view, 'for Anna only')
    expect(send.mock.calls.map(call => call[0])).toEqual(['for Anna only'])
  })

  it('is not held back again when the address changes before the channel on screen does', async () => {
    const { send, view } = openOn('/c/ch1')
    currentRoute.value = parseRoute('/dm/anna')
    await nextTick()
    await typeAndEnter(view, 'hello lobby')
    expect(send.mock.calls.map(call => call[0])).toEqual(['hello lobby'])
  })

  it('is sent from the chat beside a Talk whatever the address names', async () => {
    currentRoute.value = parseRoute('/dm/anna')
    const chat = useChatStore()
    const send = vi.spyOn(chat, 'sendMessage').mockResolvedValue(null)
    chat.activeChannel = null
    const view = mount(ChatArea, { attachTo: document.body, props: { panel: true } })
    chat.activeChannel = general
    await nextTick()
    await typeAndEnter(view, 'hello Talk')
    expect(send.mock.calls.map(call => call[0])).toEqual(['hello Talk'])
  })

  it('goes when the conversation does not open and the page moves to a channel, which then takes messages', async () => {
    const { send, view } = openOn('/dm/anna')
    await typeAndEnter(view, 'for Anna only')
    currentRoute.value = parseRoute('/c/ch1')
    await nextTick()
    expect(box(view).element.value).toBe('')
    expect(getDraft('me', channelDraftKey('ch1'))).toBeNull()
    expect(notices()).toEqual(['for Anna only'])
    await typeAndEnter(view, 'hello lobby')
    expect(send.mock.calls.map(call => call[0])).toEqual(['hello lobby'])
  })
})
