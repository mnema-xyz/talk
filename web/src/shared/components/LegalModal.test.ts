import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { setLocale } from '../../i18n'
import de from '../../i18n/de.json'
import en from '../../i18n/en.json'
import LegalModal from './LegalModal.vue'
import BaseDialog from './BaseDialog.vue'
import type { ServerLegal } from '../../types/rest'
const legal: ServerLegal = { legal_version: '1.7', media_retention_days: 7, operator_country: 'Synthetic country', operator_email: 'operator@example.com', operator_name: 'Synthetic operator', project_notice: 'Synthetic notice', session_expiry_days: 10, stun_servers: ['stun:stun.example.com'], turn_servers: [], builtin_turn: false, update_check: true, address_detection: true, clock_check: true }
let wrapper: ReturnType<typeof mount<typeof LegalModal>>
beforeEach(() => { setLocale('en') })
afterEach(() => { wrapper?.unmount(); vi.unstubAllGlobals(); setLocale('de') })
describe('LegalModal', () => {
  it('renders validated server policy and each document tab', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(legal))))
    wrapper = mount(LegalModal)
    await flushPromises()
    expect(wrapper.text()).toContain('Synthetic operator')
    expect(wrapper.text()).toContain('stun:stun.example.com')
    expect(wrapper.text()).toContain('1.7')
    expect(wrapper.find('[data-testid="legal-update-check"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="legal-address-detection"]').text()).toContain('stun.cloudflare.com')
    expect(wrapper.find('[data-testid="legal-clock-check"]').text()).toContain('time.cloudflare.com')
    expect(wrapper.findAll('section')).toHaveLength(5)
    const tabs = wrapper.findAll('button[aria-pressed]')
    for (const [index, sections] of [[1, 1], [2, 2], [3, 1], [4, 1], [0, 5]] as const) {
      await tabs[index]!.trigger('click')
      expect(tabs[index]!.attributes('aria-pressed')).toBe('true')
      expect(wrapper.findAll('section')).toHaveLength(sections)
    }
    await wrapper.findAll('button').at(-1)!.trigger('click')
    wrapper.getComponent(BaseDialog).vm.$emit('close')
    expect(wrapper.emitted('close')).toHaveLength(2)
  })
  it.each([['en', en], ['de', de]] as const)('tells in %s who sees the activity totals and that they can be hidden', async (locale, texts) => {
    setLocale(locale)
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(legal))))
    wrapper = mount(LegalModal)
    await flushPromises()
    const table = wrapper.get('table').text()
    expect(table).toContain(texts.legal.privacy.activityPurpose)
    expect(table).toContain(texts.legal.privacy.activityRetention)
  })

  it('names the push services and what this server keeps for them, in both languages and without the server\'s answer', () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('synthetic offline')))
    for (const [locale, kept, mark] of [
      ['en', 'stores the push address', 'by a mark, which notifications belong to the same conversation'],
      ['de', 'Push-Adresse', 'an einer Kennung, welche Benachrichtigungen zum selben Gespräch gehören'],
    ] as const) {
      setLocale(locale)
      wrapper = mount(LegalModal)
      const text = wrapper.find('[data-testid="legal-push"]').text()
      for (const word of ['Google', 'Mozilla', 'Apple', 'Microsoft', kept, mark]) expect(text).toContain(word)
      wrapper.unmount()
    }
  })
  it.each(['blank', 'unavailable', 'invalid', 'rejected'] as const)('keeps default policy when the response is %s', async mode => {
    const fetcher = vi.fn<typeof fetch>()
    if (mode === 'rejected') fetcher.mockRejectedValue(new Error('synthetic offline'))
    else fetcher.mockResolvedValue(new Response(JSON.stringify(mode === 'blank' ? { ...legal, legal_version: '', media_retention_days: 0, session_expiry_days: 0, operator_name: '', operator_email: '', operator_country: '', project_notice: '', stun_servers: [], builtin_turn: false, update_check: false, address_detection: false, clock_check: false } : {}), { status: mode === 'unavailable' ? 503 : 200 }))
    vi.stubGlobal('fetch', fetcher)
    wrapper = mount(LegalModal)
    await flushPromises()
    expect(wrapper.text()).not.toContain('admin@example.com')
    expect(wrapper.find('a[href^="mailto:"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="legal-email-unset"]').text()).toBe('not specified by the operator')
    expect(wrapper.text()).not.toContain('v1.4')
    expect(wrapper.find('[data-testid="legal-update-check"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="legal-address-detection"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="legal-clock-check"]').exists()).toBe(false)
  })
  it('says what is kept of voice messages, their text, "Who\'s in?" and the screen sharing log, in both languages', async () => {
    for (const locale of ['en', 'de'] as const) {
      setLocale(locale)
      vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(legal))))
      wrapper = mount(LegalModal)
      await flushPromises()
      const text = wrapper.text()
      for (const said of locale === 'en'
        ? ['Voice messages', 'Text of voice messages', 'No outside speech service', '“Who’s in?”', 'over for 7 days', 'not end-to-end encrypted', 'guests see only the question']
        : ['Sprachnachrichten', 'Text zu Sprachnachrichten', 'Ein fremder Spracherkennungsdienst wird nicht genutzt', '„Wer ist dabei?“', 'sobald ihr Ende 7 Tage zurückliegt', 'nicht Ende-zu-Ende-verschlüsselt', 'Gäste sehen nur die Frage']) expect(text).toContain(said)
      expect(wrapper.find('[data-testid="legal-shares"]').text()).toMatch(locale === 'en' ? /at most once a minute/ : /höchstens einmal pro Minute/)
      wrapper.unmount()
    }
  })
  it.each([
    { name: 'built-in relay only', turn: [] as string[], builtin: true, external: false, none: true },
    { name: 'external TURN only', turn: ['turn:turn.example.test:3478'], builtin: false, external: true, none: false },
    { name: 'both', turn: ['turn:turn.example.test:3478'], builtin: true, external: true, none: false },
    { name: 'neither', turn: [] as string[], builtin: false, external: false, none: true }
  ])('describes the TURN relays for $name', async ({ turn, builtin, external, none }) => {
    for (const locale of ['en', 'de'] as const) {
      setLocale(locale)
      vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ ...legal, stun_servers: [], turn_servers: turn, builtin_turn: builtin }))))
      wrapper = mount(LegalModal)
      await flushPromises()
      expect(wrapper.find('[data-testid="legal-builtin-turn"]').exists()).toBe(builtin)
      expect(wrapper.find('[data-testid="legal-external-turn"]').exists()).toBe(external)
      expect(wrapper.find('[data-testid="legal-no-stun"]').exists()).toBe(none)
      if (external) expect(wrapper.find('[data-testid="legal-external-turn"]').text()).toContain('turn.example.test')
      if (builtin) expect(wrapper.find('[data-testid="legal-builtin-turn"]').text()).toMatch(locale === 'en' ? /part of this server/ : /Teil dieses Servers/)
      await wrapper.findAll('button[aria-pressed]')[2]!.trigger('click')
      expect(wrapper.text()).not.toMatch(/coturn/i)
      wrapper.unmount()
    }
  })
  it.each([
    { name: 'the usual days', sent: {}, address: 'kept for 7 days', row: 'Until the operator deletes them' },
    { name: 'days of the operator', sent: { guest_address_days: 1, guest_retention_days: 90 }, address: 'kept for 1 day after', row: '90 days after the visit' },
    { name: 'no address kept', sent: { guest_address_days: 0, guest_retention_days: 0 }, address: 'is not stored with your visit', row: 'Until the operator deletes them' }
  ])('tells guests what is kept with $name', async ({ sent, address, row }) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ ...legal, ...sent }))))
    wrapper = mount(LegalModal)
    await flushPromises()
    expect(wrapper.find('[data-testid="legal-guests"]').text()).toContain(address)
    expect(wrapper.text()).toContain(row)
  })
})
