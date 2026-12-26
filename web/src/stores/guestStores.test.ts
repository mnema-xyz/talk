import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { setLocale } from '../i18n'
import { userFixture } from '../test-fixtures.fixture'
import { ApiError } from '../shared/lib/api'
import { pendingConfirm } from '../shared/lib/confirm'
import { membershipFixture } from '../shared/lib/guestMembership.fixture'
import { closeGuestLink, deleteGuestNow, takeBack } from '../shared/lib/guestMembershipActions'
import { useGuestDoorStore } from './guestDoor'
import { useGuestMembershipStore } from './guestMembership'
import { useGuestRequestsStore, type GuestQuestion } from './guestRequests'
import { useToastStore } from './toast'

const api = vi.hoisted(() => vi.fn())
vi.mock('../shared/lib/api', async importOriginal => ({ ...(await importOriginal<typeof import('../shared/lib/api')>()), api }))

const answer = async (yes: boolean) => { pendingConfirm.value?.resolve(yes); await flushPromises() }
const toasts = () => useToastStore().toasts.map(toast => toast.text)
const leo: GuestQuestion = { id: 'q1', name: 'Leo', scope: 'chat', channel_id: 'room' }

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  api.mockReset()
})

describe('the questions of waiting guests', () => {
  it('sends one answer however often the button is pressed, and ignores the end of an unknown one', async () => {
    let settle = () => {}
    api.mockReturnValue(new Promise<void>(resolve => { settle = resolve }))
    const store = useGuestRequestsStore()
    store.heard(leo)
    store.heard({ ...leo, id: 'q2' })
    store.heard({ ...leo, name: 'Leon' })
    expect(store.questions.map(q => q.name)).toEqual(['Leon', 'Leo'])
    const came = store.shiftedAt
    store.done('unknown')
    expect(store.shiftedAt).toBe(came)
    const first = store.answer('q1', true)
    await store.answer('q1', false)
    expect(api).toHaveBeenCalledTimes(1)
    settle()
    await first
    store.reset()
    expect(store.questions).toEqual([])
  })
})

describe('what is known about a guest', () => {
  it('keeps the last answer when the server is away, and forgets it when the guest is gone', async () => {
    const store = useGuestMembershipStore()
    api.mockResolvedValueOnce(membershipFixture())
    await store.look('max')
    api.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'later'))
    await store.look('max')
    expect(store.asked('max')).toBe(true)
    api.mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', 'gone')).mockResolvedValueOnce(userFixture({ id: 'max' }))
    await store.look('max')
    expect(store.asked('max')).toBe(false)
    api.mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', 'gone')).mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', 'gone'))
    await store.look('ida')
    expect(store.came.ida).toBeUndefined()
  })

  it('drops an answer that arrives after signing out', async () => {
    const store = useGuestMembershipStore()
    api.mockResolvedValueOnce(membershipFixture())
    const late = store.look('max')
    store.reset()
    await late
    expect(store.known).toEqual({})
  })
})

describe('the actions on a guest', () => {
  it('does nothing without a yes', async () => {
    void takeBack('max', 'Max')
    await answer(false)
    void closeGuestLink('link-1', 'Close your link')
    await answer(false)
    expect(api).not.toHaveBeenCalled()
  })

  it('says when taking back or closing did not work', async () => {
    api.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'somebody else was quicker')).mockResolvedValueOnce(membershipFixture())
    void takeBack('max', 'Max')
    await answer(true)
    expect(toasts()).toContain('somebody else was quicker')
    vi.spyOn(useGuestDoorStore(), 'closeLink').mockResolvedValueOnce(false)
    void closeGuestLink('link-1', 'Close your link')
    await answer(true)
    expect(toasts()).toHaveLength(2)
  })

  it('asks about deleting also when the time of the visit is unknown, and stays on the reports question', async () => {
    const done = deleteGuestNow('max', 'Max', '')
    expect(pendingConfirm.value?.body).toMatch(/^If Max is still inside, they are sent away/)
    await answer(false)
    expect(await done).toBe(false)
    api.mockRejectedValueOnce(new Error(''))
    const failed = deleteGuestNow('max', 'Max', '')
    await answer(true)
    expect(await failed).toBe(false)
    expect(toasts()).toContain('The guest could not be deleted. Try again.')
  })
})
