import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { channelFixture, fixtureId, userFixture } from '../../test-fixtures.fixture'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useTalkNoticesStore } from '../../stores/talkNotices'
import { settingsTab } from '../../shared/lib/settingsDialog'
import { setLocale } from '../../i18n'
import SettingsDialog from './SettingsDialog.vue'
import TalkNoticeSettingsPanel from './TalkNoticeSettingsPanel.vue'

const apiMock = vi.hoisted(() => vi.fn())
vi.mock('../../shared/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('../../shared/lib/api')>()
  return { ...actual, api: apiMock }
})

const LOUNGE_ID = fixtureId(501)
const GAME_ID = fixtureId(502)

function setup(opts: { features?: string[]; bells?: string[]; quietFrom?: number; quietTo?: number; mayBeNamed?: boolean } = {}) {
  setActivePinia(createPinia())
  setLocale('de')
  useServerFeaturesStore().list = opts.features ?? ['talks.notice']
  useAuthStore().user = userFixture({ id: fixtureId(1), username: 'anna' })
  useChatStore().uncategorized = [
    channelFixture({ id: GAME_ID, name: 'Spieleabend', slug: 'spieleabend', type: 'voice' }),
    channelFixture({ id: LOUNGE_ID, name: 'Lounge', slug: 'lounge', type: 'voice' }),
  ]
  apiMock.mockReset()
  apiMock.mockImplementation(async (path: string, init?: { method?: string }) => {
    if (path === '/api/me/talk-notices' && !init?.method) {
      return {
        may_be_named: opts.mayBeNamed ?? true,
        quiet_from: opts.quietFrom ?? 1380,
        quiet_to: opts.quietTo ?? 540,
        bells: opts.bells ?? [GAME_ID, LOUNGE_ID],
      }
    }
    return undefined
  })
}

beforeEach(() => vi.restoreAllMocks())
afterEach(() => setLocale('de'))

describe('SettingsDialog talks tab visibility', () => {
  it('hides the talks tab completely while talks.notice is shut', async () => {
    setup({ features: [] })
    settingsTab.value = 'privacy'
    const dialog = mount(SettingsDialog, { global: { stubs: { Teleport: true } } })
    await flushPromises()
    expect(dialog.find('[data-testid="settings-tab-talks"]').exists()).toBe(false)
  })

  it('shows the talks tab and renders TalkNoticeSettingsPanel when talks.notice is open', async () => {
    setup()
    settingsTab.value = 'talks'
    const dialog = mount(SettingsDialog, { global: { stubs: { Teleport: true } } })
    await flushPromises()
    expect(dialog.find('[data-testid="settings-tab-talks"]').exists()).toBe(true)
    expect(dialog.find('[data-testid="talk-notice-settings"]').exists()).toBe(true)
  })
})

describe('TalkNoticeSettingsPanel', () => {
  it('lists belled Talks alphabetically, toggles bells while keeping the row to undo, and updates may_be_named', async () => {
    setup()
    const w = mount(TalkNoticeSettingsPanel)
    await flushPromises()

    const rows = w.findAll('[data-testid="talk-notice-bell-row"]')
    expect(rows.map(r => r.text())).toEqual(['Lounge', 'Spieleabend'])

    const loungeSwitch = w.get(`[data-testid="talk-notice-row-switch-${LOUNGE_ID}"]`)
    expect(loungeSwitch.attributes('aria-checked')).toBe('true')
    await loungeSwitch.trigger('click')
    await flushPromises()
    expect(loungeSwitch.attributes('aria-checked')).toBe('false')
    expect(w.findAll('[data-testid="talk-notice-bell-row"]')).toHaveLength(2)

    const namedSwitch = w.get('[data-testid="talk-notice-may-be-named"]')
    await namedSwitch.trigger('click')
    await flushPromises()
    expect(namedSwitch.attributes('aria-checked')).toBe('false')
    expect(apiMock).toHaveBeenCalledWith('/api/me/talk-notices', { method: 'PUT', json: { may_be_named: false } })
  })

  it('validates and saves quiet hours and shows empty state or load errors cleanly', async () => {
    setup({ bells: [] })
    const w = mount(TalkNoticeSettingsPanel)
    await flushPromises()
    expect(w.find('[data-testid="talk-notice-bells-empty"]').exists()).toBe(true)

    const from = w.get('[data-testid="talk-notice-quiet-from"]')
    const to = w.get('[data-testid="talk-notice-quiet-to"]')
    await from.setValue('25:99')
    await from.trigger('blur')
    expect(w.find('[data-testid="talk-notice-quiet-error"]').exists()).toBe(true)
    expect(from.attributes('aria-invalid')).toBe('true')

    await from.setValue('22:30')
    await to.setValue('08:15')
    await to.trigger('keydown.enter')
    await flushPromises()
    expect(w.find('[data-testid="talk-notice-quiet-error"]').exists()).toBe(false)
    expect(useTalkNoticesStore().quietFrom).toBe(22 * 60 + 30)
    expect(useTalkNoticesStore().quietTo).toBe(8 * 60 + 15)

    // Load failure displays inline alert.
    apiMock.mockRejectedValueOnce(new Error('boom'))
    const failing = mount(TalkNoticeSettingsPanel)
    await flushPromises()
    expect(failing.find('[data-testid="talk-notice-load-error"]').exists()).toBe(true)
  })
})
