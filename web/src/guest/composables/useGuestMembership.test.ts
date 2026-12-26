import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { GuestApiError } from '../lib/guestApi'
import { setGuestLocale } from '../lib/guestI18n'
import type { GuestMe } from '../../types/rest'
import { LOOK_EVERY_MS, useGuestMembership } from './useGuestMembership'

const ME: GuestMe = {
  id: 'u-guest', name: 'Max', membership: 'none', place: { scope: 'talk', name: 'Game night' }, channel_id: 'ch',
  can_write: true, can_react: true, can_speak: true, entered_at: '2026-12-25T10:00:00Z', ends_at: '2026-12-25T22:00:00Z'
}
const PASSWORD = 'long-enough-1'

function setup(membership: GuestMe['membership'] = 'none') {
  const me = ref<GuestMe | null>({ ...ME, membership })
  const api = {
    getMe: vi.fn(async (): Promise<GuestMe | null> => ({ ...ME, membership: 'asked' })),
    askMembership: vi.fn(async () => {}),
    signUp: vi.fn(async (_username: string, _password: string) => {})
  }
  const onMember = vi.fn()
  return { me, api, onMember, way: useGuestMembership({ api, me, onMember }) }
}

beforeEach(() => { vi.useFakeTimers(); setGuestLocale('en') })
afterEach(() => { vi.useRealTimers() })

describe('the way from guest to member', () => {
  it('asks once, then looks whether somebody allows it, or takes it back', async () => {
    const { me, api, way } = setup()
    await vi.advanceTimersByTimeAsync(3 * LOOK_EVERY_MS)
    expect(api.getMe).not.toHaveBeenCalled()

    await Promise.all([way.ask(), way.ask()])
    expect(api.askMembership).toHaveBeenCalledTimes(1)
    expect(me.value?.membership).toBe('asked')

    api.getMe.mockResolvedValue({ ...ME, membership: 'allowed' })
    await vi.advanceTimersByTimeAsync(LOOK_EVERY_MS)
    expect(me.value?.membership).toBe('allowed')
    way.openForm()
    expect(way.step.value).toBe('form')

    api.getMe.mockResolvedValue({ ...ME, membership: 'asked' })
    await vi.advanceTimersByTimeAsync(LOOK_EVERY_MS)
    expect(way.step.value).toBe('visit')

    way.dispose()
    api.getMe.mockClear()
    await vi.advanceTimersByTimeAsync(3 * LOOK_EVERY_MS)
    expect(api.getMe).not.toHaveBeenCalled()
  })

  it('takes "asked already" as asked, and says when the question did not arrive or nobody answers', async () => {
    const twice = setup()
    twice.api.askMembership.mockRejectedValue(new GuestApiError(409, 'CONFLICT', 'you have asked already', ''))
    await twice.way.ask()
    expect(twice.me.value?.membership).toBe('asked')

    const failed = setup()
    failed.api.askMembership.mockRejectedValue(new GuestApiError(500, 'X', '', ''))
    await failed.way.ask()
    expect(failed.me.value?.membership).toBe('none')
    expect(failed.way.error.value).not.toBe('')

    failed.api.askMembership.mockReturnValue(new Promise(() => {}))
    const asked = failed.way.ask()
    expect(failed.way.error.value).toBe('')
    await vi.advanceTimersByTimeAsync(20_000)
    await asked
    expect(failed.way.error.value).not.toBe('')
    expect(failed.way.asking.value).toBe(false)
  })

  it('checks the name and the password before the server does, and shows what the server refuses', async () => {
    const { api, way, onMember } = setup('allowed')
    way.openForm()
    for (const [username, password] of [['', PASSWORD], ['m', PASSWORD], ['max..x', PASSWORD], ['max', 'short']] as const) {
      await way.signUp(username, password)
      expect(way.error.value).not.toBe('')
    }
    expect(api.signUp).not.toHaveBeenCalled()

    api.signUp.mockRejectedValueOnce(new GuestApiError(409, 'CONFLICT', '', 'That username is already taken.'))
    await way.signUp('max', PASSWORD)
    expect(way.error.value).toBe('That username is already taken.')
    expect(way.step.value).toBe('form')

    await way.signUp(' Max ', PASSWORD)
    expect(api.signUp).toHaveBeenLastCalledWith('Max', PASSWORD)
    expect(way.step.value).toBe('done')
    expect(onMember).toHaveBeenCalledTimes(1)
  })

  it('counts as a member when the server says so first and its answer is lost', async () => {
    const { api, way, onMember } = setup('allowed')
    expect(way.signedUpHere()).toBe(false)
    let fail!: (reason: Error) => void
    api.signUp.mockReturnValue(new Promise((_, reject) => { fail = reject }))
    way.openForm()
    const saving = way.signUp('max', PASSWORD)
    expect(way.signedUpHere()).toBe(true)
    fail(new Error('gone'))
    await saving
    expect(way.step.value).toBe('done')
    expect(way.signedUpHere()).toBe(true)
    expect(onMember).toHaveBeenCalledTimes(1)
  })

  it('keeps the offer small after "not now" and starts over with the next visit', async () => {
    const { me, way } = setup('allowed')
    way.notNow()
    expect(way.later.value).toBe(true)
    way.openForm()
    way.stayGuest()
    expect(way.step.value).toBe('visit')
    way.reset()
    expect(way.later.value).toBe(false)
    me.value = null
    await nextTick()
    way.dispose()
  })
})
