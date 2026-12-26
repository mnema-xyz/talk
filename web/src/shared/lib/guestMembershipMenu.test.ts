import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { setLocale, t } from '../../i18n'
import { useAuthStore } from '../../stores/auth'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { useGuestMembershipStore } from '../../stores/guestMembership'
import { useToastStore } from '../../stores/toast'
import { userFixture } from '../../test-fixtures.fixture'
import type { ContextMenuItem } from '../components/menuTypes'
import { adminTabRequest } from './adminRequest'
import { ApiError } from './api'
import { pendingConfirm } from './confirm'
import { membershipFixture } from './guestMembership.fixture'
import { deleteGuestNow, takeInTarget } from './guestMembershipActions'
import { guestHeadItems, guestSection, guestTakeInItems, lookAtGuest } from './guestMembershipMenu'

const api = vi.hoisted(() => vi.fn())
vi.mock('./api', async importOriginal => ({ ...(await importOriginal<typeof import('./api')>()), api }))

const max = { id: 'max', is_guest: true, display_name: 'Max' }
const ids = (items: ContextMenuItem[]) => items.map(item => item.id).filter(Boolean)
const press = (items: ContextMenuItem[], id: string) => {
  const item = items.find(entry => entry.id === id)
  if (!item || item.type === 'separator' || !item.action) throw new Error(`no ${id}`)
  item.action()
}
const answer = async (yes: boolean) => { pendingConfirm.value?.resolve(yes); await flushPromises() }
const signIn = (role: 'admin' | 'user', id = 'anna') => { useAuthStore().user = userFixture({ id, role }) }

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  api.mockReset()
  takeInTarget.value = null
  adminTabRequest.value = null
  pendingConfirm.value?.resolve(false)
  signIn('user')
  const door = useGuestDoorStore()
  door.released = true
  door.enabled = true
})

async function looked(over: Parameters<typeof membershipFixture>[0] = {}) {
  api.mockResolvedValueOnce(membershipFixture(over))
  lookAtGuest(max)
  await flushPromises()
}

describe("a guest's menu", () => {
  it('says since when, and offers to take in only after the guest asked', async () => {
    await looked({ asked_at: undefined })
    expect(guestHeadItems(max)[0]?.label).toMatch(/^Max, guest since /)
    expect(guestTakeInItems(max)).toEqual([])
    await looked()
    press(guestTakeInItems(max), 'guest-take-in')
    expect(takeInTarget.value).toBe('max')
  })

  it('asks for nothing about a member', () => {
    lookAtGuest({ id: 'bea' })
    expect(api).not.toHaveBeenCalled()
    expect([...guestHeadItems({ id: 'bea' }), ...guestSection({ id: 'bea' })]).toEqual([])
  })

  it('takes the yes back after asking first', async () => {
    await looked({ allowed_by_id: 'anna', allowed_by_name: 'Anna', can_take_back: true })
    press(guestTakeInItems(max), 'guest-take-back')
    api.mockResolvedValue(membershipFixture())
    await answer(true)
    expect(api).toHaveBeenCalledWith('/api/guests/max/membership', { method: 'DELETE' })
  })

  it("shows somebody else's yes without a way back for those who may not", async () => {
    await looked({ allowed_by_id: 'bea', allowed_by_name: 'Bea' })
    expect(ids(guestTakeInItems(max))).toEqual(['guest-allowed'])
  })

  it("closes the link the guest came through, warning that its other guests leave", async () => {
    await looked({ link_owner_id: 'anna' })
    expect(ids(guestSection(max))).toContain('guest-close-link')
    press(guestSection(max), 'guest-close-link')
    expect(pendingConfirm.value?.body).toContain('not only this guest')
    api.mockResolvedValue(undefined)
    await answer(true)
    expect(api).toHaveBeenCalledWith('/api/guest-links/link-1', { method: 'DELETE' })
  })

  it("names the link's maker, and offers it to nobody who may not close it", async () => {
    await looked()
    expect(ids(guestSection(max))).not.toContain('guest-close-link')
    signIn('admin')
    expect(guestSection(max).map(item => item.label)).toContain('Close Bea’s link')
    expect(ids(guestSection(max))).toContain('guest-erase')
  })

  it('has the time from the profile for a member who may not invite', async () => {
    api.mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', 'no')).mockResolvedValueOnce(userFixture({ id: 'max', is_guest: true, created_at: '2026-12-25T21:38:00Z' }))
    lookAtGuest(max)
    await flushPromises()
    expect(useGuestMembershipStore().came.max).toBe('2026-12-25T21:38:00Z')
    expect(guestTakeInItems(max)).toEqual([])
  })
})

describe('deleting a guest now', () => {
  async function erase(failure?: ApiError, yes = true) {
    if (failure) api.mockRejectedValueOnce(failure)
    else api.mockResolvedValueOnce(undefined)
    const done = deleteGuestNow('max', 'Max', 'Max, guest since 9:38 PM.')
    await answer(yes)
    return done
  }

  it('asks first, and says it cannot be undone', async () => {
    const done = deleteGuestNow('max', 'Max', 'Since then.')
    expect(pendingConfirm.value?.body).toContain('cannot be undone')
    await answer(false)
    expect(await done).toBe(false)
    expect(api).not.toHaveBeenCalled()
    expect(await erase()).toBe(true)
    expect(api).toHaveBeenCalledWith('/api/admin/guests/max', { method: 'DELETE' })
  })

  it('says that a report is open and leads to the reports', async () => {
    const done = erase(new ApiError(409, 'CONFLICT', t('errors.detail.guestReported')))
    await flushPromises()
    expect(pendingConfirm.value?.body).toBe(t('errors.detail.guestReported'))
    await answer(true)
    expect(await done).toBe(false)
    expect(adminTabRequest.value).toBe('reports')
  })

  it('takes the row away when the guest is gone or a member now, and keeps it otherwise', async () => {
    expect(await erase(new ApiError(404, 'NOT_FOUND', 'gone'))).toBe(true)
    expect(await erase(new ApiError(409, 'CONFLICT', t('errors.detail.guestIsMemberNow')))).toBe(true)
    expect(await erase(new ApiError(503, 'UNAVAILABLE', 'later'))).toBe(false)
    expect(useToastStore().toasts.map(toast => toast.text)).toContain('later')
  })
})
