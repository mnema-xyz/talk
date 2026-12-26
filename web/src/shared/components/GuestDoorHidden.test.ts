import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import ChatHeader from '../../chat/components/ChatHeader.vue'
import TalkParticipantList from '../../talk/components/TalkParticipantList.vue'
import GuestAdminSection from '../../admin/components/GuestAdminSection.vue'
import { fullText } from '../../directives/fullText'
import { tooltip } from '../../directives/tooltip'
import { i18nPlugin, setLocale } from '../../i18n'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { ApiError } from '../lib/api'
import { channelFixture, messageFixture, userFixture, voiceUserFixture } from '../../test-fixtures.fixture'
import GuestCourse from './GuestCourse.vue'
import GuestDoorHost from './GuestDoorHost.vue'

vi.mock('../lib/api', async importOriginal => {
  const real = await importOriginal<typeof import('../lib/api')>()
  return {
    ...real,
    api: vi.fn((url: string) => {
      if (url === '/api/health') return Promise.resolve({ features: useServerFeaturesStore().list })
      if (url === '/api/admin/guests' && useGuestDoorStore().released) {
        return Promise.resolve({ settings: { enabled: false, who: 'create_invites' }, pause: { active: true, until: new Date(Date.now() + 7_200_000).toISOString() }, links: [], visits: [] })
      }
      if (url === '/api/me/guest-links' || url === '/api/admin/guests' || url.startsWith('/api/channels/')) {
        return Promise.reject(new ApiError(404, 'NOT_FOUND', 'off'))
      }
      if (url.startsWith('/api/me/saved')) return Promise.resolve({ items: [], has_more: false })
      if (url.startsWith('/api/mentions')) return Promise.resolve({ messages: [], has_more: false })
      if (url.startsWith('/api/me/reminders') || url.startsWith('/api/me/scheduled')) return Promise.resolve({ items: [] })
      return Promise.resolve([])
    })
  }
})

const MARKS = ['hop-in', 'guest-count', 'talk-guests-heading', 'guest-arrival', 'guest-pause-banner', 'guest-admin']
const global = { plugins: [i18nPlugin], directives: { tooltip, fullText } }

function absent(html: string, ids: readonly string[]) {
  for (const id of ids) expect(html, id).not.toContain(`data-testid="${id}"`)
}

function mountSurfaces() {
  const chat = useChatStore()
  const channel = channelFixture({ id: 'room', name: 'general', type: 'text' })
  chat.uncategorized = [channel]
  chat.activeChannel = channel
  chat.messages = [messageFixture({ channel_id: 'room', created_at: '2026-01-01T00:00:00Z' })]
  useAuthStore().user = userFixture({ id: 'owner', role: 'admin' })
  const door = useGuestDoorStore()
  door.pause = { active: true, until: new Date(Date.now() + 7_200_000).toISOString() }
  door.visits = [{
    id: 'g', name: 'Max', channel_id: 'room', link_id: 'l', link_owner_id: 'a', link_owner_name: 'Anna', at: '2026-01-01T00:00:01Z', present: true
  }]
  const header = mount(ChatHeader, { global })
  const list = mount(TalkParticipantList, {
    props: { users: [voiceUserFixture({ id: 'g', username: 'guest-1', display_name: 'Max', is_guest: true })] },
    global
  })
  const host = mount(GuestDoorHost, { global })
  const course = mount(GuestCourse, { props: { index: 0, at: '2026-01-01T00:00:00Z' }, global })
  const admin = mount(GuestAdminSection, { global })
  return { door, header, list, host, course, admin, all: [header, list, host, course, admin] as VueWrapper[] }
}

describe('a member while guests are switched off', () => {
  beforeEach(() => { setActivePinia(createPinia()); setLocale('en') })
  afterEach(() => { document.body.innerHTML = '' })

  it('sees none of the hop-in chrome, and sees it once the door is open', async () => {
    const parts = mountSurfaces()
    await flushPromises()
    absent(parts.all.map(item => item.html()).join('\n'), MARKS)
    parts.door.released = true
    await flushPromises()
    absent(parts.all.map(item => item.html()).join('\n'), MARKS.filter(id => id !== 'guest-admin'))
    expect(parts.admin.find('[data-testid=guest-admin]').exists()).toBe(true)
    parts.door.enabled = true
    await nextTick()
    expect(parts.header.get('[data-testid=guest-count]').text()).toBe('1 guest')
    expect(parts.header.find('[data-testid=hop-in]').exists()).toBe(true)
    expect(parts.list.get('[data-testid=talk-guests-heading]').text()).toBe('Guests')
    expect(parts.host.find('[data-testid=guest-pause-banner]').exists()).toBe(true)
    expect(parts.course.find('[data-testid=guest-arrival]').exists()).toBe(true)
    parts.all.forEach(item => item.unmount())
  })
})
