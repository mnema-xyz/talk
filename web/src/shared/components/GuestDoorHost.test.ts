import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { i18nPlugin, setLocale } from '../../i18n'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { channelFixture, messageFixture, userFixture } from '../../test-fixtures.fixture'
import { adminTabRequest } from '../lib/adminRequest'
import { closeShareLink, openShareLink, shareTarget } from '../lib/shareLink'
import GuestDoorHost from './GuestDoorHost.vue'
import ShareLinkDialog from './ShareLinkDialog.vue'

const api = vi.hoisted(() => vi.fn())
vi.mock('../lib/api', async importOriginal => ({ ...(await importOriginal<typeof import('../lib/api')>()), api }))

const NOON = new Date(2026, 11, 25, 12, 0)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOON)
  setActivePinia(createPinia())
  setLocale('en')
  api.mockReset()
  api.mockRejectedValue(new Error('offline'))
  useAuthStore().user = userFixture({ id: 'owner', role: 'admin' })
  const door = useGuestDoorStore()
  door.released = true
  door.enabled = true
  door.adminReady = true
})
afterEach(() => {
  vi.useRealTimers()
  closeShareLink()
  adminTabRequest.value = null
  document.body.innerHTML = ''
})

const host = () => mount(GuestDoorHost, { global: { plugins: [i18nPlugin], stubs: { ShareLinkDialog: true } } })
const pausedUntil = (date: Date) => { const door = useGuestDoorStore(); door.now = Date.now(); door.pause = { active: true, until: date.toISOString() } }

describe('the pause banner for administrators', () => {
  it('says until when and how long, today, tomorrow and in the last hour', async () => {
    pausedUntil(new Date(2026, 11, 25, 18, 30))
    const wrapper = host()
    expect(wrapper.text()).toContain('until today')
    expect(wrapper.text()).toContain('6 h 30 min left')
    pausedUntil(new Date(2026, 11, 26, 3, 0))
    await flushPromises()
    expect(wrapper.text()).toContain('until tomorrow')
    pausedUntil(new Date(2026, 11, 25, 12, 20))
    await flushPromises()
    expect(wrapper.text()).toContain('20 min left')
    useGuestDoorStore().pause = { active: true }
    await flushPromises()
    expect(wrapper.get('[data-testid=guest-pause-banner] p').text()).toBe('Guest links are paused')
  })

  it('ends the pause, and leads to its settings', async () => {
    pausedUntil(new Date(2026, 11, 25, 18, 0))
    const wrapper = host()
    await wrapper.get('[data-testid=guest-pause-end]').trigger('click')
    expect(api).toHaveBeenCalledWith('/api/admin/raid/guests', expect.objectContaining({ json: { active: false } }))
    await wrapper.get('[data-testid=guest-pause-settings]').trigger('click')
    expect(adminTabRequest.value).toBe('invites')
  })

  it('shows the share dialog asked for, and closes it again', async () => {
    const wrapper = host()
    openShareLink({ channelId: 'room', name: 'Lounge', scope: 'talk', type: 'voice' })
    await flushPromises()
    wrapper.findComponent(ShareLinkDialog).vm.$emit('close')
    expect(shareTarget.value).toBeNull()
  })
})

describe('what the page reads about guests', () => {
  it('asks who came into the channel that is opened, and into the channel of an opened thread', async () => {
    host()
    const chat = useChatStore()
    chat.activeChannel = channelFixture({ id: 'room', type: 'text' })
    await flushPromises()
    chat.activeThread = messageFixture({ channel_id: 'forum' })
    await flushPromises()
    const asked = api.mock.calls.map(call => call[0])
    expect(asked).toContain('/api/channels/room/guests')
    expect(asked).toContain('/api/channels/forum/guests')
  })

  it('shows a member without administration no banner and asks for no administration', async () => {
    useAuthStore().user = userFixture({ id: 'member' })
    useGuestDoorStore().adminReady = false
    pausedUntil(new Date(2026, 11, 25, 18, 0))
    const wrapper = host()
    await flushPromises()
    expect(wrapper.find('[data-testid=guest-pause-banner]').exists()).toBe(false)
    expect(api.mock.calls.map(call => call[0])).not.toContain('/api/admin/guests')
  })
})
