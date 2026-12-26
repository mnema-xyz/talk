import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { i18nPlugin, setLocale } from '../../i18n'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { pendingConfirm } from '../../shared/lib/confirm'
import GuestVisitList from './GuestVisitList.vue'

const api = vi.hoisted(() => vi.fn())
vi.mock('../../shared/lib/api', async importOriginal => ({ ...(await importOriginal<typeof import('../../shared/lib/api')>()), api }))

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  api.mockReset()
  api.mockRejectedValue(new Error('offline'))
})

const list = () => mount(GuestVisitList, { global: { plugins: [i18nPlugin] } })

describe('the guests who have been here', () => {
  it('says so when there is nobody', () => {
    expect(list().text()).toContain('Nobody to delete.')
  })

  it('tells two of one name apart by their times, and reads the list again after deleting', async () => {
    useGuestDoorStore().adminVisits = [
      { id: 'a', name: 'Max', at: '2026-12-25T21:38:00Z' },
      { id: 'b', name: 'Max', at: '2026-12-24T10:00:00Z', ended_at: '2026-12-24T11:00:00Z' }
    ]
    const wrapper = list()
    const rows = wrapper.findAll('[data-testid=guest-visit]')
    expect(rows[0]?.text()).toContain('still inside')
    expect(rows[1]?.text()).toContain(' until ')
    api.mockResolvedValueOnce(undefined)
    await wrapper.get('[data-testid=guest-visit-erase]').trigger('click')
    pendingConfirm.value?.resolve(true)
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/admin/guests/a', { method: 'DELETE' })
    expect(api).toHaveBeenCalledWith('/api/admin/guests', expect.anything())
  })

  it('shows an address only where the server sends one', () => {
    useGuestDoorStore().adminVisits = [
      { id: 'a', name: 'Max', at: '2026-12-25T21:38:00Z', address: '192.0.2.7' },
      { id: 'b', name: 'Kim', at: '2026-12-24T10:00:00Z' }
    ]
    const rows = list().findAll('[data-testid=guest-visit]')
    expect(rows[0]?.text()).toContain('IP address 192.0.2.7')
    expect(rows[1]?.text()).not.toContain('IP address')
  })
})
