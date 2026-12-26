import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { userFixture } from '../../test-fixtures.fixture'

const lib = vi.hoisted(() => ({
  listener: null as null | ((request: { channel_id: string, message_id: string, parent_id: string | null }) => void),
  eventListener: null as null | ((eventId: string) => void),
  channelListener: null as null | ((request: { channel_id: string, channel_slug: string | null }) => void),
  stop: vi.fn(),
  keep: vi.fn(async (_session: { accountId: string, isNew: boolean, isCurrent: () => boolean }) => {}),
  forget: vi.fn(async (_accountId?: string) => {}),
}))

vi.mock('../../shared/lib/webPush', () => ({
  listenForOpenRequests: (open: typeof lib.listener, openEvent: typeof lib.eventListener, openChannel: typeof lib.channelListener) => {
    lib.listener = open
    lib.eventListener = openEvent
    lib.channelListener = openChannel
    return lib.stop
  },
}))
vi.mock('../../shared/lib/pushKeep', () => ({ keepPush: lib.keep, forgetPushSession: lib.forget }))

import { usePushBridge } from './usePushBridge'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { currentRoute } from '../../shared/lib/router'
import { closeEvents, eventsRequest } from '../../events/lib/eventsDialog'

const Host = defineComponent({ setup() { usePushBridge(); return () => null } })

beforeEach(() => {
  setActivePinia(createPinia())
  lib.listener = null
  lib.stop.mockClear()
  lib.keep.mockClear()
  lib.forget.mockClear()
})
afterEach(() => vi.unstubAllGlobals())

describe('the push bridge and event reminders', () => {
  const EVENT = '44444444-4444-4444-8444-444444444444'

  beforeEach(() => closeEvents())
  afterEach(() => window.history.replaceState(null, '', '/'))

  it('shows the event a clicked reminder names', () => {
    const w = mount(Host)
    lib.eventListener?.(EVENT)
    expect(eventsRequest.value).toMatchObject({ eventId: EVENT })
    w.unmount()
  })

  it('shows the event of /?event=<id> when the click had to open the app, and tidies the address', () => {
    window.history.replaceState(null, '', `/?event=${EVENT}`)
    const w = mount(Host)
    expect(eventsRequest.value).toMatchObject({ eventId: EVENT })
    expect(window.location.search).toBe('')
    w.unmount()
  })

  it('ignores an event address that is not an id', () => {
    window.history.replaceState(null, '', '/?event=../admin')
    const w = mount(Host)
    expect(eventsRequest.value).toBeNull()
    w.unmount()
  })
})

describe('the push bridge', () => {
  it('opens the message a notification click names, a thread reply at its root', async () => {
    const chat = useChatStore()
    const goTo = vi.spyOn(chat, 'goToMessage').mockImplementation(() => {})
    const w = mount(Host)
    lib.listener?.({ channel_id: 'ch1', message_id: 'm1', parent_id: null })
    lib.listener?.({ channel_id: 'ch1', message_id: 'm2', parent_id: 'm0' })
    expect(goTo.mock.calls.map(c => c[0])).toEqual([
      { id: 'm1', channel_id: 'ch1' },
      { id: 'm2', channel_id: 'ch1', parent_id: 'm0' },
    ])
    w.unmount()
    expect(lib.stop).toHaveBeenCalled()
  })

  it('navigates for real through the chat store', () => {
    const w = mount(Host)
    lib.listener?.({ channel_id: 'ch9', message_id: 'mx', parent_id: null })
    expect(currentRoute.value).toMatchObject({ view: 'chat', channelRef: 'ch9', messageId: 'mx' })
    w.unmount()
  })

  it('opens the Talk when a Talk waiting notice is clicked', () => {
    const w = mount(Host)
    lib.channelListener?.({ channel_id: '11111111-1111-4111-8111-111111111111', channel_slug: 'lounge' })
    expect(currentRoute.value).toMatchObject({ view: 'voice', channelRef: 'lounge' })
    lib.channelListener?.({ channel_id: '11111111-1111-4111-8111-111111111111', channel_slug: null })
    expect(currentRoute.value).toMatchObject({ view: 'voice', channelRef: '11111111-1111-4111-8111-111111111111' })
    w.unmount()
  })

  it('looks after push once the account is known, and again with every new session', async () => {
    const w = mount(Host)
    const auth = useAuthStore()
    expect(lib.keep).not.toHaveBeenCalled()
    auth.user = userFixture({ id: 'me' }) // the page was opened with a session
    await nextTick()
    auth.user = userFixture({ id: 'me', display_name: 'New name' })
    await nextTick()
    expect(lib.keep.mock.calls.map(([s]) => [s.accountId, s.isNew])).toEqual([['me', false]])

    auth.newSessions++ // a password change: the same account, a new session
    await nextTick()
    const [first, second] = lib.keep.mock.calls.map(([s]) => s)
    expect(second).toMatchObject({ accountId: 'me', isNew: true })
    expect([first?.isCurrent(), second?.isCurrent()]).toEqual([false, true])

    auth.resetLocalSession()
    await nextTick()
    expect(lib.forget.mock.calls).toEqual([['me']])
    expect(second?.isCurrent()).toBe(false)
    w.unmount()
  })

  it('tells nobody that nobody is signed in while the server has not said so', async () => {
    const w = mount(Host) // the page was just opened, perhaps without a connection
    await nextTick()
    expect(lib.forget).not.toHaveBeenCalled()
    useAuthStore().resetLocalSession()
    await nextTick()
    expect(lib.forget.mock.calls).toEqual([[undefined]])
    w.unmount()
  })
})
