import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import ChatArea from './ChatArea.vue'
import ReplyComposerBar from './ReplyComposerBar.vue'
import { useChatStore } from '../../stores/chat'
import { useAuthStore } from '../../stores/auth'
import { getDraft, channelDraftKey } from '../lib/drafts'
import { currentRoute, parseRoute } from '../../shared/lib/router'
import { dmFixture, dmMemberFixture } from '../../dm.fixture'
import { useOnboardingStore } from '../../stores/onboarding'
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
    return { chat, send, view: open() }
  }

  async function typeAndEnter(view: ReturnType<typeof open>, text: string) {
    await box(view).setValue(text)
    await box(view).trigger('keydown', { key: 'Enter' })
    vi.advanceTimersByTime(500)
  }

  it('waits for the conversation, and is neither sent to the first channel nor kept there', async () => {
    const { chat, send, view } = openOn('/dm/anna')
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

  it('goes when the conversation does not open and the page moves to a channel, which then takes messages', async () => {
    const { send, view } = openOn('/dm/anna')
    await typeAndEnter(view, 'for Anna only')
    currentRoute.value = parseRoute('/c/ch1')
    await nextTick()
    expect(box(view).element.value).toBe('')
    expect(getDraft('me', channelDraftKey('ch1'))).toBeNull()
    await typeAndEnter(view, 'hello lobby')
    expect(send.mock.calls.map(call => call[0])).toEqual(['hello lobby'])
  })
})
