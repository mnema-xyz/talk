import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { i18nPlugin, setLocale } from '../../i18n'
import { useAuthStore } from '../../stores/auth'
import { useToastStore } from '../../stores/toast'
import { userFixture } from '../../test-fixtures.fixture'
import { membershipFixture } from '../lib/guestMembership.fixture'
import { ApiError } from '../lib/api'
import { PERMISSION_BITS } from '../lib/permissions'
import TakeInDialog from './TakeInDialog.vue'

const api = vi.hoisted(() => vi.fn())
vi.mock('../lib/api', async importOriginal => ({ ...(await importOriginal<typeof import('../lib/api')>()), api }))

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  api.mockReset()
  useAuthStore().user = userFixture({ id: 'anna', display_name: 'Anna' })
})
afterEach(() => { document.body.innerHTML = '' })

async function open(over: Parameters<typeof membershipFixture>[0] = {}) {
  api.mockResolvedValue(membershipFixture(over))
  const wrapper = mount(TakeInDialog, { props: { userId: 'max' }, attachTo: document.body, global: { plugins: [i18nPlugin] } })
  await flushPromises()
  return wrapper
}

describe('the take-in window', () => {
  it('says who, through whose link and what they will see and may do, with the focus on Cancel', async () => {
    const wrapper = await open({ same_name: true, write_wait_minutes: 5, speak_wait_minutes: 10 })
    const text = wrapper.text()
    for (const part of ['Take in Max as a member?', 'Game night', 'Bea', 'general', 'Lounge', 'with camera and screen', 'direct messages', 'already a member called Max', 'after 5 min', 'after 10 min', '“Taken in by Anna”']) expect(text).toContain(part)
    expect((document.activeElement as HTMLElement).textContent).toContain('Cancel')
    expect(wrapper.get('[data-testid=take-in-confirm]').text()).toBe('Take in Max')
  })

  it('promises only what every new member gets', async () => {
    const wrapper = await open({ permissions: PERMISSION_BITS.view_channel, place: { scope: 'post', name: 'ideas', title: 'Trip' } })
    expect(wrapper.text()).toContain('see: general')
    expect(wrapper.text()).toContain('the post “Trip” in ideas')
    expect(wrapper.text()).not.toContain('join these Talks')
    expect(wrapper.text()).not.toContain('direct messages')
  })

  it('takes in on the button and closes', async () => {
    const wrapper = await open()
    await wrapper.get('[data-testid=take-in-confirm]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/guests/max/membership', { method: 'PUT' })
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('stays open and says why when the server refuses', async () => {
    const wrapper = await open()
    api.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'somebody else allows it already'))
    await wrapper.get('[data-testid=take-in-confirm]').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(useToastStore().toasts.map(toast => toast.text)).toContain('somebody else allows it already')
  })

  it('offers nothing to press when somebody said yes, nobody asked or the guest is gone', async () => {
    expect((await open({ allowed_by_id: 'bea', allowed_by_name: 'Bea' })).find('[data-testid=take-in-confirm]').exists()).toBe(false)
    expect((await open({ asked_at: undefined })).find('[data-testid=take-in-confirm]').exists()).toBe(false)
    setActivePinia(createPinia())
    api.mockRejectedValue(new ApiError(404, 'NOT_FOUND', 'gone'))
    const wrapper = mount(TakeInDialog, { props: { userId: 'max' }, global: { plugins: [i18nPlugin] } })
    await flushPromises()
    expect(wrapper.text()).toContain('cannot be taken in any more')
  })
})
