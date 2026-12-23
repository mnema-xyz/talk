// Whom a Talk waits for after a server restart (awaited.ts): only when the first
// list after my connection is back proves a restart, and never for longer than
// the server would keep a seat. Whatever is not certain costs me my keys instead.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { fixtureId, userFixture, voiceUserFixture } from '../../test-fixtures.fixture'
import { momentNow } from '../../shared/lib/moment'
import { useAuthStore } from '../auth'
import { useVoiceStore } from '../voice'
import { SEAT_GRACE_MS } from './awaited'

vi.mock('../../talk/lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

const [me, bo, cy] = [fixtureId(1), fixtureId(2), fixtureId(3)] as [string, string, string]
const [TALK, OTHER] = [fixtureId(90), fixtureId(91)] as [string, string]
const BEFORE: [string, string][] = [[me, '10:00:00'], [bo, '10:01:00'], [cy, '10:02:00']]
const stay = (time: string) => `2026-01-01T${time}Z`
const user = (id: string, time: string) => voiceUserFixture({ id, joined_at: stay(time) })
const listed = (users: [string, string][], talk = TALK) => ({ [talk]: Object.fromEntries(users.map(([id, time]) => [id, user(id, time)])) })

const voice = () => useVoiceStore()
const awaited = () => Object.keys(voice().awaited)
const list = (users: [string, string][] = [], talk = TALK) => { voice().setVoiceSnapshot(listed(users, talk)) }
const joins = (id: string, time: string, talk = TALK) => { voice().handleVoiceStateUpdate({ action: 'join', channel_id: talk, started_at: stay(time), user: user(id, time) }) }
const leaves = (id: string, talk = TALK) => { voice().handleVoiceStateUpdate({ action: 'leave', channel_id: talk, user_id: id }) }
/** The connection drops now; the last frame came `silentMs` ago. */
const drops = (silentMs = 0) => {
  const now = momentNow()
  voice().connectionLost({ mono: now.mono - silentMs, wall: now.wall - silentMs })
}
const pass = (ms: number) => { vi.advanceTimersByTime(ms) }

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  useAuthStore().user = userFixture({ id: me })
  list(BEFORE)
  voice().setChannel(TALK)
})
afterEach(() => { vi.useRealTimers() })

describe('after a restart of the server', () => {
  it('everybody it does not list yet is awaited, my seat is not lost, and only who is listed is shown', () => {
    drops()
    pass(2000)
    list([[bo, '11:00:00']])
    expect(awaited()).toEqual([cy])
    expect(Object.keys(voice().channelUsers[TALK] ?? {})).toEqual([bo])
    expect(voice().seatLost).toBe(0)
  })

  it('a member that comes back is awaited no more, and not again when it leaves', () => {
    drops()
    pass(2000)
    list()
    joins(bo, '11:00:00')
    expect(awaited()).toEqual([cy])
    leaves(bo)
    expect(awaited()).toEqual([cy])
  })

  it('a member that sits in another Talk is not awaited, whether it is listed there or comes in later', () => {
    drops()
    pass(2000)
    list([[bo, '11:00:00']], OTHER)
    expect(awaited()).toEqual([cy])
    joins(cy, '11:00:05', OTHER)
    expect(awaited()).toEqual([])
  })

  it('the wait ends 30 s after the last sign of the server, not after I noticed the drop', () => {
    drops(8000)
    pass(4000)
    list()
    pass(SEAT_GRACE_MS - 12_001)
    expect(awaited()).toEqual([bo, cy])
    pass(1)
    expect(awaited()).toEqual([])
  })

  it('news of a join or a leave that comes before the list changes nothing about what the list proves', () => {
    drops()
    pass(2000)
    joins(bo, '11:00:00')
    leaves(cy)
    list([[bo, '11:00:00']])
    expect(awaited()).toEqual([])
    expect(voice().seatLost).toBe(0)
  })

  it('a leave in another Talk is no leave here', () => {
    drops()
    pass(2000)
    list()
    leaves(bo, OTHER)
    expect(awaited()).toEqual([bo, cy])
  })
})

describe('the server ran on', () => {
  it('and kept my seat: whoever is missing left, and I go on, however long I was away by my clocks', () => {
    drops(25_000)
    pass(20_000)
    list([[me, '10:00:00'], [bo, '10:01:00']])
    expect(awaited()).toEqual([])
    expect(voice().seatLost).toBe(0)
  })

  it.each([
    ['another member\'s stay goes on', [[bo, '10:01:00']], TALK],
    ['a stay in another Talk goes on', [[fixtureId(5), '09:00:00']], OTHER],
  ] as [string, [string, string][], string][])('and gave my seat up, since %s: nobody is awaited', (_name, users, talk) => {
    voice().setVoiceSnapshot({ ...listed(BEFORE), ...listed([[fixtureId(5), '09:00:00']], OTHER) })
    drops()
    pass(2000)
    list(users, talk)
    expect(awaited()).toEqual([])
    expect(voice().seatLost).toBe(1)
  })
})

describe('nobody can tell what happened: my seat is lost, and nobody is awaited', () => {
  const lost = () => {
    expect(awaited()).toEqual([])
    expect(voice().seatLost).toBe(1)
  }

  it('when the server gave its last sign 30 s ago or more', () => {
    drops(20_000)
    pass(10_000)
    list()
    lost()
  })

  it.each([['two minutes', 120_000], ['an hour', 3_600_000]])('when the laptop slept for %s and noticed the dead connection only at the wake', (_name, slept) => {
    const heard = momentNow()
    vi.setSystemTime(Date.now() + slept)
    voice().connectionLost(heard)
    pass(1500)
    list()
    lost()
  })

  it('when the clock was set back meanwhile', () => {
    drops()
    pass(20_000)
    vi.setSystemTime(Date.now() - 3_600_000)
    list()
    lost()
  })

  it('when the connection came back and dropped again before a list: the first drop counts', () => {
    drops()
    pass(20_000)
    drops()
    pass(11_000)
    list()
    lost()
  })

  it('when the server never listed me', () => {
    list([[bo, '10:01:00']])
    drops()
    pass(1000)
    list()
    lost()
  })
})

describe('a second restart while some are still on their way', () => {
  function secondRestart() {
    drops()
    pass(2000)
    list()
    joins(me, '11:00:00')
    joins(bo, '11:00:01')
    pass(20_000)
    drops()
    pass(3000)
    list()
  }

  it('everybody is awaited, each until 30 s after the server forgot them', () => {
    secondRestart()
    expect(awaited().sort()).toEqual([bo, cy])
    // 25 s after the first drop, 3 s after the second.
    pass(5000)
    expect(awaited()).toEqual([bo])
    pass(22_000)
    expect(awaited()).toEqual([])
  })

  it('the end of the first wait does not touch what I know about the second drop', () => {
    drops()
    pass(2000)
    list()
    joins(me, '11:00:00')
    joins(bo, '11:00:01')
    pass(25_000)
    drops()
    // The first wait would end here.
    pass(5000)
    list()
    expect(awaited()).toEqual([bo])
    expect(voice().seatLost).toBe(0)
  })
})

describe('in another Talk, or in none', () => {
  it('nobody is awaited any more', () => {
    drops()
    pass(2000)
    list()
    voice().setChannel(OTHER)
    expect(awaited()).toEqual([])
    voice().disconnect()
    drops()
    list()
    expect(awaited()).toEqual([])
    expect(voice().seatLost).toBe(0)
  })
})
