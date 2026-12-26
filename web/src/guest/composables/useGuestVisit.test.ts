import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import type { GuestMe } from '../../types/rest'
import type { GuestApi } from '../lib/guestApi'
import { createFixtureGuestCall } from '../lib/guestCall'
import { createFixtureGuestLive } from '../lib/guestLive'
import { useGuestVisit } from './useGuestVisit'

const loaded = vi.hoisted(() => ({ openGuestTalk: vi.fn() }))
vi.mock('../call/guestTalk', () => ({ openGuestTalk: loaded.openGuestTalk }))

const ME: GuestMe = {
  id: 'u-guest', name: 'Max', membership: 'none', place: { scope: 'talk', name: 'Game night' }, channel_id: 'ch',
  can_write: true, can_react: true, can_speak: true, entered_at: '2026-12-25T10:00:00Z', ends_at: '2026-12-25T22:00:00Z'
}

function setup(getMe: GuestApi['getMe'] = async () => ME) {
  const door = { me: ref<GuestMe | null>(ME), updateRights: vi.fn(), endVisit: vi.fn() }
  const api = { getMe, listMessages: vi.fn().mockResolvedValue([]) } as unknown as GuestApi
  const onSignedUp = vi.fn()
  return { door, onSignedUp, visit: useGuestVisit({ api, door, onSignedUp }) }
}

afterEach(() => { loaded.openGuestTalk.mockReset() })

describe('a visit in a Talk', () => {
  it('loads the call, says so meanwhile, and asks the server whether the visit stands', async () => {
    const live = createFixtureGuestLive()
    loaded.openGuestTalk.mockReturnValue({ live, call: createFixtureGuestCall({ micState: 'listen_only' }) })
    let answer: () => Promise<GuestMe | null> = async () => ME
    const { visit } = setup(() => answer())
    visit.start(ME)
    expect(visit.messages.value).toBeNull()
    await vi.waitFor(() => expect(visit.talk.value).not.toBeNull())
    expect(live.joinTalkCount).toBe(1)

    const stands = loaded.openGuestTalk.mock.calls[0]![1] as () => Promise<boolean | null>
    expect(await stands()).toBe(true)
    answer = async () => null
    expect(await stands()).toBe(false)
    answer = async () => { throw new Error('offline') }
    expect(await stands()).toBeNull()
    visit.stop()
    expect(visit.liveStatus.value).toBe('closed')
  })

  it('starts nothing when the guest left while the call was loading', async () => {
    const { visit } = setup()
    visit.start(ME)
    visit.stop()
    await flushPromises()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(loaded.openGuestTalk).not.toHaveBeenCalled()
  })

  it('tells the page of the end once, whoever ended the visit', async () => {
    const live = createFixtureGuestLive()
    loaded.openGuestTalk.mockReturnValue({ live, call: createFixtureGuestCall({ micState: 'listen_only' }) })
    const { visit, door, onSignedUp } = setup()
    visit.start(ME)
    await vi.waitFor(() => expect(visit.talk.value).not.toBeNull())
    live.push({ type: 'voice_kicked', payload: { reason: 'nobody_here' } })
    live.push({ type: 'guest_state', payload: { can_write: false, can_react: false, can_speak: false, ended: 'nobody_here' } })
    expect(door.endVisit.mock.calls).toEqual([['nobody_here']])

    visit.start(ME)
    await vi.waitFor(() => expect(visit.talk.value).not.toBeNull())
    live.push({ type: 'guest_state', payload: { can_write: false, can_react: false, can_speak: false, ended: 'signed_up' } })
    expect(onSignedUp).toHaveBeenCalledTimes(1)
    expect(door.endVisit).toHaveBeenCalledTimes(1)
  })
})
