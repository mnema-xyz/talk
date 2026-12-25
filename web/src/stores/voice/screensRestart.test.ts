// The shared screen I watch when the server restarts: it comes back by itself
// with its sharer, whoever of us is back first. A share that ended stays ended.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { fixtureId, userFixture, voiceUserFixture } from '../../test-fixtures.fixture'
import type { SubscribeRequest } from '../../types/events'
import { useAuthStore } from '../auth'
import { useVoiceStore } from '../voice'

vi.mock('../../talk/lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

const [me, anna, ben] = [fixtureId(1), fixtureId(2), fixtureId(3)] as [string, string, string]
const TALK = fixtureId(90)
const START = Date.parse('2026-01-01T12:00:00Z')

const voice = () => useVoiceStore()
const user = (id: string) => voiceUserFixture({ id, joined_at: new Date().toISOString() })
const list = (...ids: string[]) => { voice().setVoiceSnapshot({ [TALK]: Object.fromEntries(ids.map(id => [id, user(id)])) }) }
const comesIn = (id: string) => { voice().handleVoiceStateUpdate({ action: 'join', channel_id: TALK, started_at: new Date().toISOString(), user: user(id) }) }
const leaves = (id: string) => { voice().handleVoiceStateUpdate({ action: 'leave', channel_id: TALK, user_id: id }) }
const publishes = (id: string, screen: boolean, camera = false) => { voice().handleMediaState({ channel_id: TALK, user_id: id, screen, camera }) }
const watched = () => Object.keys(voice().watchedScreens)
/** My connection is back and the call goes on over a new one. */
const resume = () => { voice().resetRemoteMedia(); voice().settleWatches() }
/** What the server is told about whom I watch, from now on. */
const requests = () => {
  const sent: SubscribeRequest[] = []
  voice().setSubscriptionSink(request => { sent.push(request) })
  return sent
}
const pass = (ms: number) => { vi.advanceTimersByTime(ms) }

beforeEach(() => {
  vi.useFakeTimers({ now: START })
  setActivePinia(createPinia())
  useAuthStore().user = userFixture({ id: me })
  list(me, anna, ben)
  voice().setChannel(TALK)
  publishes(anna, true)
  voice().watchScreen(anna)
  pass(64_000)
})
afterEach(() => { vi.useRealTimers() })

describe('after a restart of the server', () => {
  it('a sharer who is back long after me is watched again', () => {
    list(ben)
    resume()
    pass(14_000)
    expect(watched()).toEqual([anna])
    comesIn(anna)
    pass(4000)
    publishes(anna, true)
    pass(60_000)
    expect(watched()).toEqual([anna])
  })

  it('a sharer whose camera is there before the share is watched again', () => {
    list(ben)
    resume()
    comesIn(anna)
    publishes(anna, false, true)
    pass(2000)
    publishes(anna, true, true)
    pass(60_000)
    expect(watched()).toEqual([anna])
  })

  it('a sharer who was back before me and is not sharing yet is watched again', () => {
    list(anna)
    resume()
    pass(8000)
    publishes(anna, true)
    pass(60_000)
    expect(watched()).toEqual([anna])
  })

  it('a second drop on the way back does not lose the choice', () => {
    list(ben)
    resume()
    comesIn(me)
    pass(1000)
      pass(1000)
    list(ben)
    resume()
    comesIn(anna)
    publishes(anna, true)
    pass(60_000)
    expect(watched()).toEqual([anna])
  })

  it('nor does one after which the server lists me and not the sharer yet', () => {
    list(ben)
    resume()
    comesIn(me)
    pass(3000)
    // The stays the restarted server told before: this list alone does not look like a restart.
    voice().setVoiceSnapshot({ [TALK]: { ...voice().channelUsers[TALK] } })
    resume()
    pass(9000)
    comesIn(anna)
    pass(2000)
    publishes(anna, true)
    pass(60_000)
    expect(watched()).toEqual([anna])
  })

  it('a sharer who comes back without the share is no longer watched, also when they share anew later', () => {
    list(ben)
    resume()
    comesIn(anna)
    const sent = requests()
    publishes(anna, false, true)
    pass(15_000)
    expect(watched()).toEqual([])
    expect(sent).toEqual([{ kind: 'screen', user_id: anna, on: false }])
    publishes(anna, true, true)
    expect(watched()).toEqual([])
  })

  it('a sharer who does not come back is no longer watched', () => {
    list(ben)
    resume()
    pass(35_000)
    expect(watched()).toEqual([])
  })

  it('a share that comes back and then ends stays ended', () => {
    list(anna)
    resume()
    publishes(anna, true)
    publishes(anna, false)
    expect(watched()).toEqual([])
  })

  it('a sharer who leaves again on the way back is no longer watched', () => {
    list(anna)
    resume()
    leaves(anna)
    expect(watched()).toEqual([])
  })

  it('nothing is taken back after I stopped watching or went to another Talk', () => {
    list(ben)
    resume()
    voice().unwatchScreen(anna)
    comesIn(anna)
    publishes(anna, true)
    pass(60_000)
    expect(watched()).toEqual([])
  })
})

describe('while the server ran on', () => {
  // The same stays as before: only my own connection was gone.
  const samePeople = (...ids: string[]) => {
    const joined_at = new Date(START).toISOString()
    voice().setVoiceSnapshot({ [TALK]: Object.fromEntries(ids.map(id => [id, voiceUserFixture({ id, joined_at })])) })
  }

  it('a share that ended meanwhile is dropped as soon as the room state is in', () => {
    samePeople(me, anna, ben)
    resume()
    expect(watched()).toEqual([anna])
    const sent = requests()
    pass(5000)
    expect(watched()).toEqual([])
    expect(sent).toEqual([{ kind: 'screen', user_id: anna, on: false }])
  })

  it('a share the room state says is over is dropped at once', () => {
    samePeople(me, anna, ben)
    resume()
    const sent = requests()
    publishes(anna, false, true)
    expect(watched()).toEqual([])
    expect(sent).toEqual([{ kind: 'screen', user_id: anna, on: false }])
  })

  it('a sharer who left meanwhile is dropped', () => {
    samePeople(me, ben)
    resume()
    pass(5000)
    expect(watched()).toEqual([])
  })
})
