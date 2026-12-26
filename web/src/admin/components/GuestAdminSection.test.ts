import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { i18nPlugin, setLocale } from '../../i18n'
import { useChatStore } from '../../stores/chat'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { channelFixture, userFixture } from '../../test-fixtures.fixture'
import { useToastStore } from '../../stores/toast'
import GuestAdminSection from './GuestAdminSection.vue'

const api = vi.hoisted(() => vi.fn())
const confirm = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../../shared/lib/api', async importOriginal => {
  const real = await importOriginal<typeof import('../../shared/lib/api')>()
  return { ...real, api }
})
vi.mock('../../shared/lib/confirm', () => ({ confirm }))

const overview = {
  settings: { enabled: true, who: 'create_invites' as const },
  pause: { active: false },
  visits: [],
  links: [{
    ask: false, channel_id: 'room', code: 'x7Kp2mQa', created_at: '2026-12-25T10:00:00Z', created_by: 'anna',
    expires_at: '2026-12-25T22:40:00Z', guests: 1, hidden: false, id: 'link', max_guests: 10, scope: 'talk', works: true
  }]
}

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  api.mockReset()
  confirm.mockClear()
  api.mockResolvedValue(overview)
  const chat = useChatStore()
  chat.uncategorized = [channelFixture({ id: 'room', name: 'Game night', type: 'voice' })]
  chat.members = [userFixture({ id: 'anna', username: 'anna', display_name: 'Anna Vogt' })]
  const door = useGuestDoorStore()
  door.released = true
})
afterEach(() => { document.body.innerHTML = '' })

describe('the guest admin blocks', () => {
  it('shows the switch, the flood cards, who may invite, and the open links', async () => {
    const wrapper = mount(GuestAdminSection, { global: { plugins: [i18nPlugin] } })
    await flushPromises()
    expect(wrapper.get('[data-testid=guest-enabled]').attributes('aria-checked')).toBe('true')
    expect(wrapper.text()).toContain('When strangers flood in')
    expect(wrapper.text()).toContain('Who may invite guests')
    expect(wrapper.text()).toContain('Open guest links')
    expect(wrapper.get('[data-testid=guest-open-link]').text()).toContain('x7Kp2mQa')
    expect(wrapper.get('[data-testid=guest-open-link]').text()).toContain('Game night')
    expect(wrapper.get('[data-testid=guest-open-link]').text()).toContain('Anna Vogt')
    expect(wrapper.get('[data-testid=guest-open-link]').text()).not.toMatch(/2026/)
    const hours = wrapper.findAll('[data-testid=guest-pause-hour]').map(button => button.text())
    expect(hours).toEqual(['1 hour', '6 hours', '12 hours', '24 hours'])
    expect(wrapper.get('[data-testid=guest-shut]').text()).toBe('Shut the door')

    const until = new Date(Date.now() + 6 * 3_600_000).toISOString()
    api.mockResolvedValueOnce({ active: true, until })
    await wrapper.get('[data-testid=guest-shut]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/admin/raid/guests', expect.objectContaining({
      method: 'PUT', json: { active: true, remove_guests: false, hours: 6 }
    }))
    expect(wrapper.find('[data-testid=guest-paused]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Guest links, paused for now')

    api.mockResolvedValueOnce({ active: false })
    await wrapper.get('[data-testid=guest-paused-end]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/api/admin/raid/guests', expect.objectContaining({
      method: 'PUT', json: { active: false }
    }))
    expect(wrapper.find('[data-testid=guest-paused]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('names the flood in German and does not invent a code the server left out', async () => {
    setLocale('de')
    const withoutCode = { ...overview.links[0] }
    delete withoutCode.code
    api.mockResolvedValue({ ...overview, links: [withoutCode] })
    const wrapper = mount(GuestAdminSection, { global: { plugins: [i18nPlugin] } })
    await flushPromises()
    expect(wrapper.text()).toContain('Wenn Fremde hereinströmen')
    expect(wrapper.text()).toContain('Tür schließen')
    expect(wrapper.text()).toContain('Offene Gast-Links')
    expect(wrapper.text()).toContain('Gäste dürfen vorbeischauen')
    expect(wrapper.get('[data-testid=guest-open-link]').text()).not.toContain('x7Kp2mQa')
    expect(wrapper.text()).not.toContain('reinschauen')
    expect(wrapper.text()).not.toContain('Gastlinks')
    wrapper.unmount()
  })
})

describe('the guest admin actions', () => {
  async function section() {
    const wrapper = mount(GuestAdminSection, { global: { plugins: [i18nPlugin] } })
    await flushPromises()
    return wrapper
  }
  const toasts = () => useToastStore().toasts.map(toast => toast.text)

  it('saves the switch and who may invite at once, and says when saving failed', async () => {
    const wrapper = await section()
    api.mockResolvedValueOnce({ enabled: true, who: 'manage_invites' })
    await wrapper.get('[data-testid=guest-who-manage] input').trigger('change')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/api/admin/guests/settings', expect.objectContaining({ json: { enabled: true, who: 'manage_invites' } }))
    api.mockRejectedValueOnce(new Error('offline'))
    await wrapper.get('[data-testid=guest-enabled]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid=guest-enabled]').attributes('aria-checked')).toBe('true')
    expect(toasts()).toEqual(['Saved.', expect.stringContaining('Try again')])
  })

  it('asks before sending all guests away, and reports a pause that did not start or end', async () => {
    const wrapper = await section()
    await wrapper.get('[data-testid=guest-all-out] input').trigger('change')
    await wrapper.findAll('[data-testid=guest-pause-hour]')[0]!.trigger('click')
    api.mockClear()
    confirm.mockResolvedValueOnce(false)
    await wrapper.get('[data-testid=guest-shut]').trigger('click')
    await flushPromises()
    expect(api).not.toHaveBeenCalled()
    api.mockRejectedValueOnce(new Error('offline'))
    await wrapper.get('[data-testid=guest-shut]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/api/admin/raid/guests', expect.objectContaining({ json: { active: true, remove_guests: true, hours: 1 } }))
    expect(toasts()).toHaveLength(1)
    useToastStore().toasts.splice(0)
    useGuestDoorStore().notePause({ active: true, until: new Date(Date.now() + 1_800_000).toISOString() })
    await flushPromises()
    api.mockRejectedValueOnce(new Error('offline'))
    await wrapper.get('[data-testid=guest-paused-end]').trigger('click')
    await flushPromises()
    expect(toasts()).toHaveLength(1)
    useGuestDoorStore().notePause(null)
  })

  it('closes a link only after a yes, and says when closing failed', async () => {
    const wrapper = await section()
    api.mockClear()
    confirm.mockResolvedValueOnce(false)
    await wrapper.get('[data-testid=guest-open-close]').trigger('click')
    await flushPromises()
    expect(api).not.toHaveBeenCalled()
    api.mockRejectedValueOnce(new Error('offline'))
    await wrapper.get('[data-testid=guest-open-close]').trigger('click')
    await flushPromises()
    expect(toasts()).toHaveLength(1)
    api.mockResolvedValueOnce(undefined)
    await wrapper.get('[data-testid=guest-open-close]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid=guest-open-link]').exists()).toBe(false)
    expect(wrapper.text()).toContain('No open guest links.')
  })
})
