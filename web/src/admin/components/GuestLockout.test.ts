import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { i18nPlugin, setLocale } from '../../i18n'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { useToastStore } from '../../stores/toast'
import GuestLockout from './GuestLockout.vue'

const confirm = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../../shared/lib/confirm', () => ({ confirm }))

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  confirm.mockClear()
  useGuestDoorStore().released = true
})

const open = () => mount(GuestLockout, { global: { plugins: [i18nPlugin] } })

describe('all guests out from the lockdown window', () => {
  it('asks first, then pauses the links and removes the guests', async () => {
    const pause = vi.spyOn(useGuestDoorStore(), 'setPause').mockResolvedValue(true)
    const wrapper = open()
    await wrapper.get('[data-testid=guest-lockout-hours]').setValue(3)
    confirm.mockResolvedValueOnce(false)
    await wrapper.get('[data-testid=guest-all-out]').trigger('click')
    await flushPromises()
    expect(pause).not.toHaveBeenCalled()
    await wrapper.get('[data-testid=guest-all-out]').trigger('click')
    await flushPromises()
    expect(pause).toHaveBeenCalledWith(true, true, 3)
    expect(useToastStore().toasts).toHaveLength(0)
  })

  it('refuses hours outside 1 to 24 before asking, and says when the server refused', async () => {
    const pause = vi.spyOn(useGuestDoorStore(), 'setPause').mockResolvedValue(false)
    const wrapper = open()
    await wrapper.get('[data-testid=guest-lockout-hours]').setValue(25)
    await wrapper.get('[data-testid=guest-all-out]').trigger('click')
    expect(wrapper.find('[role=alert]').exists()).toBe(true)
    expect(confirm).not.toHaveBeenCalled()
    await wrapper.get('[data-testid=guest-lockout-hours]').setValue(1)
    await wrapper.get('[data-testid=guest-all-out]').trigger('click')
    await flushPromises()
    expect(pause).toHaveBeenCalledWith(true, true, 1)
    expect(useToastStore().toasts).toHaveLength(1)
  })
})
