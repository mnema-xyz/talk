import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent } from 'vue'
import { channelFixture, fixtureId, userFixture } from '../../test-fixtures.fixture'
import { useAuthStore } from '../../stores/auth'
import { usePermissionsStore } from '../../stores/permissions'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useTalkNoticesStore } from '../../stores/talkNotices'
import { useChatStore } from '../../stores/chat'
import { useVoiceStore } from '../../stores/voice'
import { useTalkAloneOffer } from '../composables/useTalkAloneOffer'
import { useAccountStore } from '../../stores/account'
import { settingsTab } from '../../shared/lib/settingsDialog'
import { setLocale } from '../../i18n'
import TalkHeader from './TalkHeader.vue'
import TalkPlaceholder from './TalkPlaceholder.vue'

const apiMock = vi.hoisted(() => vi.fn())
vi.mock('../../shared/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('../../shared/lib/api')>()
  return { ...actual, api: apiMock }
})

const TALK_ID = fixtureId(401)
const ME_ID = fixtureId(1)
const OTHER_ID = fixtureId(2)

const talkChannel = () => channelFixture({ id: TALK_ID, name: 'Lounge', slug: 'lounge', type: 'voice' })

function setupWorld(opts: { features?: string[]; canConnect?: boolean; guest?: boolean } = {}) {
  setActivePinia(createPinia())
  localStorage.clear()
  setLocale('de')
  useServerFeaturesStore().list = opts.features ?? ['talks.notice']
  useAuthStore().user = Object.assign(
    userFixture({ id: ME_ID, username: 'anna', display_name: 'Anna' }),
    opts.guest ? { is_guest: true } : {},
  )
  const perms = usePermissionsStore()
  vi.spyOn(perms, 'canIn').mockImplementation((_ch, bit) => (bit === 'connect' ? opts.canConnect !== false : true))
  apiMock.mockReset()
  apiMock.mockImplementation(async (path: string, init?: { method?: string }) => {
    if (path === '/api/me/talk-notices' && !init?.method) {
      return { may_be_named: true, quiet_from: 1380, quiet_to: 540, bells: [] }
    }
    return undefined
  })
}

const headerProps = (overrides: Record<string, unknown> = {}) => ({
  channelName: 'Lounge',
  channel: talkChannel(),
  users: [],
  connected: false,
  ...overrides,
})

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(() => {
  setLocale('de')
})

describe('Talk notice shut flag', () => {
  it('renders not one pixel more and makes zero requests when talks.notice is absent', async () => {
    setupWorld({ features: [] })
    const header = mount(TalkHeader, { props: headerProps({ connected: true }) })
    const placeholder = mount(TalkPlaceholder, { props: { variant: 'empty', connected: false, canJoin: true, channel: talkChannel() } })
    await flushPromises()

    expect(header.find('[data-testid="talk-notice-button"]').exists()).toBe(false)
    expect(header.find('[data-testid="talk-notice-bar"]').exists()).toBe(false)
    expect(header.find('[data-testid="talk-notice-join-banner"]').exists()).toBe(false)
    expect(placeholder.find('[data-testid="talk-notice-offer"]').exists()).toBe(false)
    expect(apiMock).not.toHaveBeenCalled()
  })

  it('keeps the header spacing and join button as they were', () => {
    setupWorld({ features: [] })
    const header = mount(TalkHeader, { props: headerProps({ canJoin: true }) })
    const join = header.get('[data-testid="talk-header-join"]')
    for (const element of [join, header.get('header > div:last-child')]) {
      expect(element.classes().filter(name => /23rem|26rem|max-md:gap-1/.test(name))).toEqual([])
    }
  })
})

describe('TalkHeader bell and expandable bar', () => {
  it('opens the bell bar, turns the bell on/off, shows quiet hours and opens settings', async () => {
    setupWorld()
    const header = mount(TalkHeader, { props: headerProps() })
    await flushPromises()

    const bellBtn = header.get('[data-testid="talk-notice-button"]')
    expect(bellBtn.attributes('aria-pressed')).toBe('false')
    expect(header.find('[data-testid="talk-notice-bar"]').exists()).toBe(false)

    await bellBtn.trigger('click')
    expect(header.find('[data-testid="talk-notice-bar"]').exists()).toBe(true)
    expect(header.find('[data-testid="talk-notice-quiet-strip"]').exists()).toBe(false)
    expect(header.get('[data-testid="talk-notice-bar"]').text()).toContain('Höchstens einmal am Abend.')

    await header.get('[data-testid="talk-notice-bell-switch"]').trigger('click')
    await flushPromises()
    expect(bellBtn.attributes('aria-pressed')).toBe('true')
    const strip = header.get('[data-testid="talk-notice-quiet-strip"]')
    expect(strip.text()).toContain('Ruhe von 23:00 bis 09:00')

    await header.get('[data-testid="talk-notice-quiet-change"]').trigger('click')
    expect(settingsTab.value).toBe('talks')
    expect(useAccountStore().dialogOpen).toBe(true)

    await header.get('[data-testid="talk-notice-bell-switch"]').trigger('click')
    await flushPromises()
    expect(bellBtn.attributes('aria-pressed')).toBe('false')
    expect(header.find('[data-testid="talk-notice-quiet-strip"]').exists()).toBe(false)
  })

  it('hides the bell for guests and members without Connect permission', async () => {
    setupWorld({ guest: true })
    expect(mount(TalkHeader, { props: headerProps() }).find('[data-testid="talk-notice-button"]').exists()).toBe(false)

    setupWorld({ canConnect: false })
    expect(mount(TalkHeader, { props: headerProps() }).find('[data-testid="talk-notice-button"]').exists()).toBe(false)
  })
})

describe('First-join Talk notice banner', () => {
  it('shows once on join, toggles may_be_named immediately, and hides after Got it', async () => {
    setupWorld()
    const header = mount(TalkHeader, { props: headerProps({ connected: true }) })
    await flushPromises()

    const banner = header.get('[data-testid="talk-notice-join-banner"]')
    expect(banner.text()).toContain('Wer diesen Talk sehen darf')

    const sw = header.get('[data-testid="talk-notice-join-switch"]')
    expect(sw.attributes('aria-checked')).toBe('true')
    await sw.trigger('click')
    await flushPromises()
    expect(sw.attributes('aria-checked')).toBe('false')
    expect(apiMock).toHaveBeenCalledWith('/api/me/talk-notices', { method: 'PUT', json: { may_be_named: false } })

    await header.get('[data-testid="talk-notice-join-ack"]').trigger('click')
    expect(header.find('[data-testid="talk-notice-join-banner"]').exists()).toBe(false)

    // Re-mounting stays hidden because acknowledgement was remembered.
    const again = mount(TalkHeader, { props: headerProps({ connected: true }) })
    expect(again.find('[data-testid="talk-notice-join-banner"]').exists()).toBe(false)
  })
})

describe('First-join notice in a temporary Talk', () => {
  it('shows the saved switch although the Talk has no bell', async () => {
    setupWorld()
    apiMock.mockResolvedValue({ may_be_named: false, quiet_from: 1380, quiet_to: 540, bells: [] })
    const temporary = channelFixture({ id: TALK_ID, name: 'Side room', type: 'voice', is_temp: true })
    const header = mount(TalkHeader, { props: headerProps({ channel: temporary, connected: true }) })
    await flushPromises()

    expect(header.find('[data-testid="talk-notice-button"]').exists()).toBe(false)
    expect(header.get('[data-testid="talk-notice-join-switch"]').attributes('aria-checked')).toBe('false')
  })
})

describe('Offer after leaving a Talk alone', () => {
  const me = userFixture({ id: ME_ID, username: 'anna', display_name: 'Anna' })
  const ben = userFixture({ id: OTHER_ID, username: 'ben', display_name: 'Ben' })

  // The composable runs in the app shell: it outlives the Talk view.
  async function inTheShell(onScreen = true) {
    setupWorld()
    useChatStore().categories = [{ id: fixtureId(300), name: 'Talks', sort_order: 0, created_at: '2026-01-01T00:00:00Z', channels: [talkChannel()] }]
    const voice = useVoiceStore()
    const show = vi.fn()
    mount(defineComponent({ setup() { useTalkAloneOffer(show); return () => null } }))
    const placeholder = mount(TalkPlaceholder, { props: { variant: 'empty', connected: false, canJoin: true, channel: talkChannel() } })
    async function stay(others: typeof ben[]) {
      voice.currentChannelId = TALK_ID
      voice.activeView = onScreen ? 'voice' : 'chat'
      voice.channelUsers = { [TALK_ID]: Object.fromEntries([me, ...others].map(u => [u.id, { ...u, joined_at: '2026-01-01T00:00:00Z', muted: false, deafened: false }])) }
      await flushPromises()
      voice.channelUsers = {}
      voice.currentChannelId = null
      voice.activeView = 'chat'
      await flushPromises()
    }
    return { placeholder, show, stay }
  }

  it('offers the bell after leaving alone, brings the Talk back and turns the bell on when accepted', async () => {
    const { placeholder, show, stay } = await inTheShell()
    await stay([])

    expect(show).toHaveBeenCalledWith(TALK_ID)
    expect(placeholder.get('[data-testid="talk-notice-offer"]').text()).toContain('Diesmal war niemand da.')

    await placeholder.get('[data-testid="talk-notice-offer-accept"]').trigger('click')
    await flushPromises()
    expect(placeholder.find('[data-testid="talk-notice-offer"]').exists()).toBe(false)
    expect(useTalkNoticesStore().isBelled(TALK_ID)).toBe(true)
    expect(useTalkNoticesStore().panelOpenFor).toBe(TALK_ID)
  })

  it('does not pull a member back who was reading something else when they left', async () => {
    const { placeholder, show, stay } = await inTheShell(false)
    await stay([])

    expect(show).not.toHaveBeenCalled()
    expect(placeholder.find('[data-testid="talk-notice-offer"]').exists()).toBe(true)
  })

  it('does not offer when another member was there during the stay', async () => {
    const { placeholder, show, stay } = await inTheShell()
    await stay([ben])

    expect(show).not.toHaveBeenCalled()
    expect(placeholder.find('[data-testid="talk-notice-offer"]').exists()).toBe(false)
  })

  const offered = () => useTalkNoticesStore().offerChannelId === TALK_ID

  it('goes away when the member moves on', async () => {
    const { stay } = await inTheShell()
    await stay([])
    useChatStore().activeChannel = channelFixture({ id: fixtureId(999), name: 'general', type: 'text' })
    await flushPromises()
    expect(useTalkNoticesStore().offerChannelId).toBeNull()
  })

  it('comes at most once a day while nobody answers it', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000_000_000)
    const { placeholder, show, stay } = await inTheShell()
    await stay([])
    expect(offered()).toBe(true)

    clock.mockReturnValue(1_000_000_000_000 + 23 * 3_600_000)
    await stay([])
    expect(offered()).toBe(false)
    expect(show).toHaveBeenCalledTimes(1)

    clock.mockReturnValue(1_000_000_000_000 + 25 * 3_600_000)
    await stay([])
    expect(placeholder.find('[data-testid="talk-notice-offer"]').exists()).toBe(true)
  })

  it('stays away for 30 days after "Not now"', async () => {
    const day = 86_400_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000_000_000)
    const { placeholder, stay } = await inTheShell()
    await stay([])
    await placeholder.get('[data-testid="talk-notice-offer-dismiss"]').trigger('click')
    expect(placeholder.find('[data-testid="talk-notice-offer"]').exists()).toBe(false)

    clock.mockReturnValue(1_000_000_000_000 + 29 * day)
    await stay([])
    expect(offered()).toBe(false)

    clock.mockReturnValue(1_000_000_000_000 + 31 * day)
    await stay([])
    expect(offered()).toBe(true)
  })
})
