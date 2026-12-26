import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ApiError } from '../shared/lib/api'
import { guestCount } from '../shared/lib/guestDoor'
import type { GuestLink } from '../types/rest'

const api = vi.hoisted(() => vi.fn())
vi.mock('../shared/lib/api', async importOriginal => {
  const real = await importOriginal<typeof import('../shared/lib/api')>()
  return { ...real, api }
})
import { useChatStore } from './chat'
import { useGuestDoorStore } from './guestDoor'

const list = {
  links: [] as GuestLink[],
  max_live: 3,
  settings: { enabled: true, who: 'create_invites' as const },
  speak_wait_minutes: 0,
  write_wait_minutes: 0
}

beforeEach(() => {
  setActivePinia(createPinia())
  api.mockReset()
})
afterEach(() => { vi.useRealTimers() })

describe('the guest door on the server', () => {
  it('treats a 404 as switched off and leaves a network failure hidden', async () => {
    const door = useGuestDoorStore()
    api.mockResolvedValueOnce(list)
    await door.load()
    expect(door.open).toBe(true)
    api.mockRejectedValueOnce(new Error('offline'))
    await door.load()
    expect(door.released).toBe(true)
    api.mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', 'guest links are not released'))
    await door.load()
    expect(door.released).toBe(false)
    expect(door.open).toBe(false)
  })

  it('keeps active guests and past visits from GET /api/channels/{id}/guests apart', async () => {
    const door = useGuestDoorStore()
    api.mockResolvedValueOnce(list)
    await door.load()
    api.mockResolvedValueOnce({
      guests: [{ id: 'g1', name: 'Max', link_owner_id: 'a', link_owner_name: 'Anna', at: '2026-12-25T10:00:00Z' }],
      left: [{ id: 'g2', name: 'Leo', link_owner_id: 'a', link_owner_name: 'Anna', at: '2026-12-25T09:00:00Z' }]
    })
    await door.loadChannel('channel')
    expect(door.visits).toHaveLength(2)
    expect(guestCount(door.visits, 'channel')).toBe(1)

    api.mockResolvedValueOnce(undefined)
    expect(await door.removeGuest('g1')).toBe(true)
    expect(guestCount(door.visits, 'channel')).toBe(0)
    expect(door.visits).toHaveLength(2)
  })

  it('drops an arrival while the door is shut and reads channel_id from guest_arrived', () => {
    const door = useGuestDoorStore()
    const event = { channel_id: 'channel', user: { id: 'g', name: 'Max' }, link_owner: { id: 'a', name: 'Anna' }, at: '2026-12-25T10:00:00Z' }
    door.noteArrival(event)
    expect(door.visits).toEqual([])
    door.released = true
    door.enabled = true
    door.noteArrival(event)
    expect(door.visits.map(row => [row.channel_id, row.name, row.present])).toEqual([['channel', 'Max', true]])
  })

  it('validates pause hours, decodes the server pause, sends active false to end it, and expires on the clock', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-25T14:00:00Z'))
    const door = useGuestDoorStore()
    expect(await door.make({ channelId: 'c', scope: 'chat', hours: 3, guests: 2, ask: true })).toBeNull()
    expect(await door.make({ channelId: 'c', scope: 'chat', hours: 4, guests: 11, ask: false })).toBeNull()
    expect(await door.setPause(true, true, 25)).toBe(false)
    expect(await door.setPause(false, true)).toBe(false)
    expect(api).not.toHaveBeenCalled()

    const until = '2026-12-25T14:01:00Z'
    api.mockResolvedValueOnce({ active: true, until })
    expect(await door.setPause(true, false, 2)).toBe(true)
    expect(api).toHaveBeenCalledWith('/api/admin/raid/guests', expect.objectContaining({
      method: 'PUT', json: { active: true, remove_guests: false, hours: 2 }
    }))
    expect(door.paused).toBe(true)
    expect(door.pause?.until).toBe(until)

    vi.advanceTimersByTime(61_000)
    expect(door.paused).toBe(false)

    door.notePause({ active: true, until: '2026-12-25T16:00:00Z' })
    expect(door.paused).toBe(true)
    api.mockResolvedValueOnce({ active: false })
    expect(await door.setPause(false, false)).toBe(true)
    expect(api).toHaveBeenLastCalledWith('/api/admin/raid/guests', expect.objectContaining({
      method: 'PUT', json: { active: false }
    }))
    expect(door.paused).toBe(false)
  })

  it('loads admin pause and links separately from own links, and hides on 404 or 403', async () => {
    const door = useGuestDoorStore()
    door.released = true
    const ownLink: GuestLink = {
      ask: false, channel_id: 'room', code: 'x7Kp2mQa', created_at: '2026-12-25T10:00:00Z', created_by: 'me',
      expires_at: '2026-12-25T14:00:00Z', guests: 0, hidden: false, id: 'own', max_guests: 4, scope: 'talk', works: true
    }
    const otherLink: GuestLink = {
      ask: false, channel_id: 'other', created_at: '2026-12-25T10:00:00Z', created_by: 'anna',
      expires_at: '2026-12-25T14:00:00Z', guests: 1, hidden: false, id: 'other', max_guests: 10, scope: 'talk', works: true
    }
    door.links = [ownLink]
    const until = new Date(Date.now() + 3_600_000).toISOString()
    api.mockResolvedValueOnce({ settings: { enabled: true, who: 'manage_invites' }, pause: { active: true, until }, links: [otherLink], visits: [] })
    await door.loadAdmin()
    expect(door.links).toEqual([ownLink])
    expect(door.adminLinks).toEqual([otherLink])
    expect(door.paused).toBe(true)

    api.mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', 'no'))
    await door.loadAdmin()
    expect(door.released).toBe(false)
    expect(door.adminReady).toBe(true)
    door.released = true
    api.mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', 'no'))
    await door.loadAdmin()
    expect(door.adminDenied).toBe(true)
  })
})

describe('signing out or changing community', () => {
  const mine = { ...list, links: [{ id: 'l1', code: 'x7Kp2mQa' }] as unknown as GuestLink[] }

  it('forgets the member’s links with their codes', async () => {
    const door = useGuestDoorStore()
    api.mockResolvedValueOnce(mine)
    await door.load()
    useChatStore().resetCommunityState()
    expect(door.links).toEqual([])
    expect(door.released).toBe(false)
  })

  it('drops an answer that was asked before', async () => {
    const door = useGuestDoorStore()
    let answer: (data: unknown) => void = () => {}
    api.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    const loading = door.load()
    door.reset()
    answer(mine)
    await loading
    expect(door.links).toEqual([])
    expect(door.released).toBe(false)
  })
})

describe('keeping the page’s picture right after an action', () => {
  const link = { id: 'l1', channel_id: 'room', created_by: 'me' } as unknown as GuestLink
  const visit = { id: 'g', name: 'Max', channel_id: 'room', link_id: 'l1', link_owner_id: 'me', link_owner_name: 'Anna', at: '2026-12-25T10:00:00Z', present: true }
  const ready = () => {
    const door = useGuestDoorStore()
    door.released = true
    door.enabled = true
    door.links = [link]
    door.adminLinks = [link]
    door.visits = [visit]
    return door
  }

  it('counts a guest out once their link is closed or they are removed, and keeps them after a failure', async () => {
    const door = ready()
    api.mockRejectedValueOnce(new Error('offline'))
    expect(await door.removeGuest('g')).toBe(false)
    expect(door.visits[0]?.present).toBe(true)
    api.mockResolvedValueOnce(undefined)
    expect(await door.removeGuest('g')).toBe(true)
    expect(door.visits[0]?.present).toBe(false)
    door.visits = [visit]
    api.mockRejectedValueOnce(new Error('offline'))
    expect(await door.closeLink('l1')).toBe(false)
    api.mockResolvedValueOnce(undefined)
    expect(await door.closeLink('l1')).toBe(true)
    expect([door.links, door.adminLinks, door.visits[0]?.present]).toEqual([[], [], false])
  })

  it('drops links and guests when guests are switched off or all are sent out', async () => {
    let door = ready()
    api.mockResolvedValueOnce({ enabled: false, who: 'create_invites' })
    expect(await door.saveSettings({ enabled: false, who: 'create_invites' })).toBe(true)
    expect([door.open, door.links, door.visits[0]?.present]).toEqual([false, [], false])
    door = ready()
    api.mockResolvedValueOnce({ active: true })
    expect(await door.setPause(true, true, 1)).toBe(true)
    expect([door.paused, door.adminLinks, door.visits[0]?.present]).toEqual([true, [], false])
    expect(await door.setPause(true, false, 99)).toBe(false)
    api.mockRejectedValueOnce(new Error('offline'))
    expect(await door.setPause(false, false)).toBe(false)
  })

  it('takes an arrival once, and reads a channel’s guests only while the door is open', async () => {
    const door = ready()
    door.visits = []
    const arrival = { channel_id: 'room', user: { id: 'g', name: 'Max' }, link_owner: { id: 'a', name: 'Anna' }, at: '2026-12-25T10:00:00Z' }
    door.noteArrival(arrival)
    door.noteArrival(arrival)
    door.noteArrival({})
    expect(door.visits).toHaveLength(1)
    api.mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', 'no'))
    await door.loadChannel('room')
    expect(door.visits).toHaveLength(1)
    door.enabled = false
    api.mockClear()
    await door.loadChannel('room')
    door.noteArrival(arrival)
    expect(api).not.toHaveBeenCalled()
  })

  it('ends a pause by itself when its time is up', () => {
    vi.useFakeTimers()
    const door = ready()
    door.notePause({ active: true, until: new Date(Date.now() + 90_000).toISOString() })
    vi.advanceTimersByTime(60_000)
    expect(door.paused).toBe(true)
    vi.advanceTimersByTime(31_000)
    expect(door.paused).toBe(false)
  })

  it('puts a new link first in the administrator’s list, and refuses an illegal one without asking', async () => {
    const door = ready()
    door.adminReady = true
    expect(await door.make({ channelId: 'room', scope: 'talk', hours: 4, guests: 99, ask: false })).toBeNull()
    api.mockResolvedValueOnce({ ...link, id: 'new' })
    await door.make({ channelId: 'room', scope: 'talk', hours: 4, guests: 2, ask: false })
    expect(door.adminLinks.map(item => item.id)).toEqual(['new', 'l1'])
  })
})
