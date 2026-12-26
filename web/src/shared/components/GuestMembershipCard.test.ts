import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { i18nPlugin, setLocale } from '../../i18n'
import { useAuthStore } from '../../stores/auth'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { userFixture } from '../../test-fixtures.fixture'
import { pendingConfirm } from '../lib/confirm'
import { membershipFixture } from '../lib/guestMembership.fixture'
import { takeInTarget } from '../lib/guestMembershipActions'
import GuestMembershipCard from './GuestMembershipCard.vue'

const api = vi.hoisted(() => vi.fn())
vi.mock('../lib/api', async importOriginal => ({ ...(await importOriginal<typeof import('../lib/api')>()), api }))

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  api.mockReset()
  takeInTarget.value = null
  useAuthStore().user = userFixture({ id: 'anna' })
  const door = useGuestDoorStore()
  door.released = true
  door.enabled = true
})

async function card(over: Parameters<typeof membershipFixture>[0] = {}) {
  api.mockResolvedValue(membershipFixture(over))
  const wrapper = mount(GuestMembershipCard, { props: { userId: 'max' }, global: { plugins: [i18nPlugin] } })
  await flushPromises()
  return wrapper
}

describe("membership on a guest's card", () => {
  it('shows nothing until the guest asked', async () => {
    expect((await card({ asked_at: undefined })).find('[data-testid=guest-membership]').exists()).toBe(false)
  })

  it('says that they would like to, and opens the window', async () => {
    const wrapper = await card()
    expect(wrapper.text()).toContain('would like to become a member')
    await wrapper.get('[data-testid=guest-membership-take-in]').trigger('click')
    expect(takeInTarget.value).toBe('max')
  })

  it('says who took them in, and takes it back after a question', async () => {
    const wrapper = await card({ allowed_by_id: 'anna', allowed_by_name: 'Anna', can_take_back: true })
    expect(wrapper.text()).toContain('Taken in by you')
    await wrapper.get('[data-testid=guest-membership-back]').trigger('click')
    pendingConfirm.value?.resolve(true)
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/guests/max/membership', { method: 'DELETE' })
    expect((await card({ allowed_by_id: 'bea', allowed_by_name: 'Bea' })).text()).toContain('Taken in by Bea')
  })
})
