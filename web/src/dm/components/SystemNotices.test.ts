import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import SidebarDmSection from '../../app/components/SidebarDmSection.vue'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useToastStore } from '../../stores/toast'
import { useSystemNoticesStore } from '../../stores/systemNotices'
import { i18nPlugin, setLocale } from '../../i18n'
import { tooltip } from '../../directives/tooltip'
import { noticeText } from '../lib/systemNotice'
import type { SysnoticeNotice } from '../../types/rest'
import type { ApiOptions } from '../../shared/lib/api'
import { fixtureId, userFixture } from '../../test-fixtures.fixture'

const http = vi.hoisted(() => ({ api: vi.fn<(url: string, options?: ApiOptions) => Promise<unknown>>() }))
vi.mock('../../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../shared/lib/api')>()), api: http.api
}))

const at = '2026-12-22T21:14:05.123456Z'
const notice = (extra: Partial<SysnoticeNotice> = {}): SysnoticeNotice => ({
  id: fixtureId(70), kind: 'activity_viewed', actor_name: 'Nora', count: 1, created_at: at, last_at: at, read: false, ...extra
})
const listed = (...items: SysnoticeNotice[]) => ({ items, unread: items.filter(n => !n.read).length })

let wrapper: VueWrapper | undefined
function sidebar(features = ['dm', 'notices.system']) {
  useAuthStore().user = userFixture({ id: fixtureId(1) })
  useServerFeaturesStore().list = features
  useServerFeaturesStore().loaded = true
  wrapper = mount(SidebarDmSection, { global: { plugins: [i18nPlugin], directives: { tooltip } }, attachTo: document.body })
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  localStorage.clear()
  http.api.mockReset().mockResolvedValue(listed())
})
afterEach(() => { wrapper?.unmount(); document.body.innerHTML = '' })

describe('the conversation with the system', () => {
  it('is there only once the system told the member something', async () => {
    const w = sidebar()
    await useSystemNoticesStore().load()
    expect(w.find('[data-testid="system-notices-row"]').exists()).toBe(false)
    http.api.mockResolvedValue(listed(notice()))
    useChatStore().handleWSEvent({ type: 'system_notices_changed', payload: null })
    await flushPromises()
    const row = w.get('[data-testid="system-notices-row"]')
    expect(row.attributes('aria-label')).toContain('Mnema Talk, System, Nora (Owner) has just looked')
    expect(w.get('[data-testid="system-notices-unread"]').text()).toBe('1')
  })

  it('shows although the member can neither read nor start conversations', async () => {
    http.api.mockResolvedValue(listed(notice()))
    const w = sidebar(['notices.system'])
    await useSystemNoticesStore().load()
    await flushPromises()
    expect(w.find('[data-testid="system-notices-row"]').exists()).toBe(true)
  })

  it('counts as unread in the folded section', async () => {
    http.api.mockResolvedValue(listed(notice()))
    const w = sidebar()
    await useSystemNoticesStore().load()
    await w.get('[data-testid="dm-toggle"]').trigger('click')
    expect(w.get('[data-testid="dm-toggle"]').text()).toContain('1')
  })

  it('is read by opening it, and offers nothing to answer, edit or remove', async () => {
    http.api.mockResolvedValue(listed(notice()))
    const w = sidebar()
    await useSystemNoticesStore().load()
    http.api.mockClear().mockResolvedValue(listed(notice({ read: true })))
    await w.get('[data-testid="system-notices-row"]').trigger('click')
    await flushPromises()
    expect(http.api).toHaveBeenCalledExactlyOnceWith('/api/me/system-notices/read', expect.objectContaining({ method: 'POST', json: { until: at } }))
    expect(w.find('[data-testid="system-notices-unread"]').exists()).toBe(false)
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog?.querySelectorAll('[data-testid="system-notice"]')).toHaveLength(1)
    expect(dialog?.querySelector('[data-testid="system-notices-owner-only"]')?.textContent).toBe('Only the Owner can look at hidden numbers. It shows only two numbers: your time in Talks and how many messages you wrote, not what they say.')
    expect(dialog?.querySelectorAll('textarea, input, [contenteditable]')).toHaveLength(0)
    expect(dialog?.querySelectorAll('button')).toHaveLength(1) // close
  })

  it('reads a notice that arrives while it is open, and asks once when marking fails', async () => {
    http.api.mockResolvedValue(listed(notice({ read: true })))
    const w = sidebar()
    const store = useSystemNoticesStore()
    await store.load()
    await w.get('[data-testid="system-notices-row"]').trigger('click')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const later = '2026-12-22T21:20:00Z'
    http.api.mockReset().mockResolvedValueOnce(listed(notice({ count: 2, last_at: later }))).mockRejectedValue(new Error('offline'))
    await store.load()
    await flushPromises()
    expect(http.api).toHaveBeenCalledTimes(2)
    expect(http.api).toHaveBeenLastCalledWith('/api/me/system-notices/read', expect.objectContaining({ json: { until: later } }))
    expect(store.unread).toBe(1)
  })
})

describe('the words of a notice', () => {
  it('say in the list what was seen: two numbers, not what somebody wrote', async () => {
    http.api.mockResolvedValue(listed(notice({ read: true })))
    const w = sidebar()
    await useSystemNoticesStore().load()
    await w.get('[data-testid="system-notices-row"]').trigger('click')
    const said = () => document.querySelector('[data-testid="system-notices-owner-only"]')?.textContent
    expect(said()).toContain('It shows only two numbers: your time in Talks and how many messages you wrote, not what they say.')
    setLocale('de')
    await flushPromises()
    expect(said()).toContain('Gezeigt werden nur zwei Zahlen: deine Zeit im Talk und wie viele Nachrichten du geschrieben hast, nicht ihr Inhalt.')
  })

  it('are the member\'s language and say how often', () => {
    setLocale('de')
    expect(noticeText(notice())).toBe('Nora (Owner) hat gerade deine Statistik abgerufen, obwohl du sie ausgeblendet hast.')
    expect(noticeText(notice({ count: 3 }))).toBe('Nora (Owner) hat deine Statistik 3-mal abgerufen, obwohl du sie ausgeblendet hast.')
    setLocale('en')
    expect(noticeText(notice())).toBe('Nora (Owner) has just looked at your statistics although you hid them.')
    expect(noticeText(notice({ count: 3 }))).toBe('Nora (Owner) has looked at your statistics 3 times although you hid them.')
  })

  it('say that it was the Owner, whatever the Owner is called', () => {
    for (const locale of ['de', 'en'] as const) {
      setLocale(locale)
      for (const count of [1, 2]) expect(noticeText(notice({ actor_name: 'moderator', count }))).toMatch(/^moderator \(Owner\) /)
    }
  })

  it('say what became of a round, in words of the system alone', async () => {
    setLocale('de')
    expect(noticeText(notice({ kind: 'round_ready', actor_name: '' }))).toBe('Ein „Wer ist dabei?“, bei dem du dabei bist, findet statt.')
    expect(noticeText(notice({ kind: 'round_off', actor_name: '' }))).toBe('Ein „Wer ist dabei?“, bei dem du dabei bist, findet nicht statt.')
    setLocale('en')
    expect(noticeText(notice({ kind: 'round_ready', actor_name: '' }))).toBe('A “Who’s in?” you’re part of is taking place.')
    expect(noticeText(notice({ kind: 'round_off', actor_name: '' }))).toBe('A “Who’s in?” you’re part of isn’t taking place.')
    // The words about the Owner's look do not stand above notices of rounds.
    http.api.mockResolvedValue(listed(notice({ kind: 'round_off', actor_name: '', read: true })))
    const w = sidebar()
    await useSystemNoticesStore().load()
    await w.get('[data-testid="system-notices-row"]').trigger('click')
    expect(document.querySelector('[data-testid="system-notice"]')?.textContent).toContain('isn’t taking place')
    expect(document.querySelector('[data-testid="system-notices-owner-only"]')).toBeNull()
  })

  it('name an erased account and a kind this app does not know', () => {
    expect(noticeText(notice({ actor_name: '' }))).toContain('Deleted member')
    expect(noticeText(notice({ kind: 'something_new' }))).toContain('can’t show yet')
  })
})

describe('the notices of an account', () => {
  it('are not asked for on an older server and are gone after signing out', async () => {
    const store = useSystemNoticesStore()
    useServerFeaturesStore().loaded = true
    await store.load()
    expect(http.api).not.toHaveBeenCalled()
    useServerFeaturesStore().list = ['notices.system']
    http.api.mockResolvedValue(listed(notice()))
    await store.load()
    expect(store.unread).toBe(1)
    let late = (_value: unknown) => {}
    http.api.mockReturnValue(new Promise(resolve => { late = resolve }))
    const pending = store.load()
    store.reset()
    late(listed(notice()))
    await pending
    expect([store.items, store.unread]).toEqual([[], 0])
  })

  it('stay as they are when a read fails', async () => {
    useServerFeaturesStore().list = ['notices.system']
    useServerFeaturesStore().loaded = true
    const store = useSystemNoticesStore()
    http.api.mockResolvedValueOnce(listed(notice())).mockRejectedValue(new Error('offline'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await store.load()
    await store.load()
    expect(store.unread).toBe(1)
  })
})

describe('a notice about a "Who\'s in?"', () => {
  const about = { kind: 'round_ready', actor_name: '', read: true }

  it('leads to its card, and closes the list', async () => {
    http.api.mockResolvedValue(listed(notice({ ...about, channel_id: fixtureId(2), message_id: fixtureId(3) })))
    const w = sidebar()
    await useSystemNoticesStore().load()
    await flushPromises()
    const go = vi.spyOn(useChatStore(), 'goToMessage').mockImplementation(() => undefined)
    await w.get('[data-testid="system-notices-row"]').trigger('click')
    await flushPromises()
    const open = document.querySelector<HTMLButtonElement>('[data-testid="system-notice-open"]')
    expect(open?.textContent.trim()).toBe('Go to message')
    open?.click()
    await flushPromises()
    expect(go).toHaveBeenCalledWith({ id: fixtureId(3), channel_id: fixtureId(2) })
    expect(document.querySelector('[data-testid="system-notices"]')).toBeNull()
  })

  it('does not follow a message that went while the list was open, and says so', async () => {
    http.api.mockResolvedValueOnce(listed(notice({ ...about, channel_id: fixtureId(2), message_id: fixtureId(3) })))
    http.api.mockResolvedValue(listed(notice(about)))
    const w = sidebar()
    await useSystemNoticesStore().load()
    await flushPromises()
    const go = vi.spyOn(useChatStore(), 'goToMessage').mockImplementation(() => undefined)
    await w.get('[data-testid="system-notices-row"]').trigger('click')
    await flushPromises()
    document.querySelector<HTMLButtonElement>('[data-testid="system-notice-open"]')?.click()
    await flushPromises()
    expect(go).not.toHaveBeenCalled()
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual(['Message not found'])
    expect(document.querySelector('[data-testid="system-notice-open"]')).toBeNull()
  })

  it('leads nowhere once the message is gone', async () => {
    http.api.mockResolvedValue(listed(notice(about)))
    const w = sidebar()
    await useSystemNoticesStore().load()
    await flushPromises()
    await w.get('[data-testid="system-notices-row"]').trigger('click')
    await flushPromises()
    expect(document.querySelector('[data-testid="system-notice"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="system-notice-open"]')).toBeNull()
  })
})
