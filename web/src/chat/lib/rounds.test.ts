import { afterEach, describe, expect, it } from 'vitest'
import { customProblem, customRange, customStart, places, readChoice, roundRequest, roundView, startOf, startsIn, type RoundChoice } from './rounds'
import { fixtureId } from '../../test-fixtures.fixture'
import type { ChatRound } from '../../types/rest'

const zone = process.env.TZ
afterEach(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone })

/** The start of `when` for a clock that stands at `now`, as an absolute time. */
function start(tz: string, when: RoundChoice['when'], now: string): string {
  process.env.TZ = tz
  return startOf(when, new Date(now)).toISOString()
}

describe('the start of a round', () => {
  it('is this moment, an hour from it, or nine in the evening of the member\'s own clock', () => {
    expect(start('Europe/Berlin', 'now', '2026-10-22T16:02:30Z')).toBe('2026-10-22T16:02:30.000Z')
    expect(start('Europe/Berlin', 'in1h', '2026-10-22T16:02:30Z')).toBe('2026-10-22T17:02:30.000Z')
    expect(start('Europe/Berlin', 'evening', '2026-10-22T16:02:30Z')).toBe('2026-10-22T19:00:00.000Z')
    expect(start('America/New_York', 'evening', '2026-10-22T16:02:30Z')).toBe('2026-10-23T01:00:00.000Z')
  })

  it('is tomorrow evening once nine has come, also over the end of a month', () => {
    expect(start('Europe/Berlin', 'evening', '2026-10-22T18:59:59Z')).toBe('2026-10-22T19:00:00.000Z')
    expect(start('Europe/Berlin', 'evening', '2026-10-22T19:00:00Z')).toBe('2026-10-23T19:00:00.000Z')
    expect(start('Europe/Berlin', 'evening', '2026-12-31T22:30:00Z')).toBe('2027-01-01T20:00:00.000Z')
  })

  it('keeps nine at nine over both changes of the clock, and an hour an hour', () => {
    expect(start('Europe/Berlin', 'evening', '2026-03-28T21:00:00Z')).toBe('2026-03-29T19:00:00.000Z')
    expect(start('Europe/Berlin', 'evening', '2026-10-24T21:00:00Z')).toBe('2026-10-25T20:00:00.000Z')
    expect(start('Europe/Berlin', 'in1h', '2026-03-29T00:30:00Z')).toBe('2026-03-29T01:30:00.000Z')
    expect(start('Europe/Berlin', 'in1h', '2026-10-25T00:30:00Z')).toBe('2026-10-25T01:30:00.000Z')
  })

  it('takes a clock time from last time to its next turn, the first one when it comes twice', () => {
    expect(start('Europe/Berlin', '19:30', '2026-10-22T17:29:00Z')).toBe('2026-10-22T17:30:00.000Z')
    expect(start('Europe/Berlin', '00:15', '2026-10-22T21:50:00Z')).toBe('2026-10-22T22:15:00.000Z')
    expect(start('Europe/Berlin', '02:30', '2026-10-24T20:00:00Z')).toBe('2026-10-25T00:30:00.000Z')
    // On the night it is skipped the clock shows 3:30 at that moment.
    expect(start('Europe/Berlin', '02:30', '2026-03-28T20:00:00Z')).toBe('2026-03-29T01:30:00.000Z')
  })
})

describe('another time', () => {
  const now = new Date('2026-03-27T17:02:40Z')

  it('can be from the minute that is running to seven days from now', () => {
    process.env.TZ = 'Europe/Berlin'
    expect(customProblem('2026-03-27T18:02', now)).toBeNull()
    expect(customProblem('2026-03-27T18:01', now)).toBe('time')
    expect(customProblem('2026-04-03T19:02', now)).toBeNull()
    expect(customProblem('2026-04-03T19:03', now)).toBe('time')
    expect(customProblem('', now)).toBe('time')
    expect(customRange(now)).toEqual({ min: '2026-03-27T18:02', max: '2026-04-03T19:02' })
  })

  it('names an hour that the change to summer time skips', () => {
    process.env.TZ = 'Europe/Berlin'
    expect(customProblem('2026-03-29T02:30', now)).toBe('skipped')
    expect(customProblem('2026-03-29T03:00', now)).toBeNull()
  })
})

describe('the hour that comes twice in autumn', () => {
  // 02:30 in Berlin on 25 October 2026 is 00:30 UTC and, an hour later, again 01:30 UTC.
  const between = '2026-10-25T01:00:00Z'

  it('takes the second turn of a clock time once the first has passed', () => {
    expect(start('Europe/Berlin', '02:30', between)).toBe('2026-10-25T01:30:00.000Z')
    expect(customProblem('2026-10-25T02:30', new Date(between))).toBeNull()
    expect(customStart('2026-10-25T02:30', new Date(between))?.toISOString()).toBe('2026-10-25T01:30:00.000Z')
  })

  it('keeps the first turn while that is still ahead, and tomorrow once both are over', () => {
    process.env.TZ = 'Europe/Berlin'
    expect(customStart('2026-10-25T02:30', new Date('2026-10-25T00:00:00Z'))?.toISOString()).toBe('2026-10-25T00:30:00.000Z')
    expect(start('Europe/Berlin', '02:30', '2026-10-25T01:40:00Z')).toBe('2026-10-26T01:30:00.000Z')
    expect(customProblem('2026-10-25T02:30', new Date('2026-10-25T01:40:00Z'))).toBe('time')
  })
})

describe('a stored choice', () => {
  const choice: RoundChoice = { text: 'Among Us?', when: 'evening', needed: 3, talkId: fixtureId(7) }

  it('comes back as it was', () => {
    expect(readChoice(JSON.parse(JSON.stringify(choice)))).toEqual(choice)
    expect(readChoice({ ...choice, when: '19:30', talkId: null })).toEqual({ ...choice, when: '19:30', talkId: null })
  })

  it('is none when anything in it is not what the page wrote', () => {
    for (const broken of [null, 'x', [], { ...choice, text: ' ' }, { ...choice, text: 3 }, { ...choice, when: '25:00' }, { ...choice, when: 7 }, { ...choice, needed: 0 }, { ...choice, needed: 51 }, { ...choice, needed: 2.5 }, { ...choice, needed: '3' }]) {
      expect(readChoice(broken), JSON.stringify(broken)).toBeNull()
    }
    expect(readChoice({ ...choice, talkId: 9 })?.talkId).toBeNull()
  })

  it('names no Talk in the request when there is none', () => {
    const at = new Date('2026-10-22T19:00:00Z')
    expect(roundRequest(choice, at)).toEqual({ text: 'Among Us?', start_time: '2026-10-22T19:00:00.000Z', needed: 3, talk_id: fixtureId(7) })
    expect(roundRequest({ ...choice, text: ' x ', talkId: null }, at)).toEqual({ text: 'x', start_time: '2026-10-22T19:00:00.000Z', needed: 3 })
  })
})

it('counts down in the steps of the push about the same round', () => {
  const at = (minutes: number) => startsIn(minutes * 60_000, 0)
  expect([at(-6), at(-5), at(-4), at(0), at(1), at(59), at(60), at(89), at(90), at(180), at(36 * 60 - 1), at(36 * 60), at(7 * 24 * 60)]).toEqual([
    'started', 'started', 'now', 'now', { unit: 'minute', count: 1 }, { unit: 'minute', count: 59 }, { unit: 'hour', count: 1 }, { unit: 'minute', count: 89 },
    { unit: 'hour', count: 2 }, { unit: 'hour', count: 3 }, { unit: 'hour', count: 36 }, { unit: 'day', count: 2 }, { unit: 'day', count: 7 }
  ])
})

describe('what a card is about', () => {
  const HOUR = 3_600_000
  const asked = Date.parse('2026-10-22T16:00:00Z')
  const at = (ms: number) => new Date(ms).toISOString()
  const planned: ChatRound = { start_time: at(asked + 3 * HOUR), closes_at: at(asked + 3 * HOUR), needed: 2, in: [fixtureId(1)], state: 'open' }

  it('takes answers while it is open and its end has not passed', () => {
    expect(roundView(planned, at(asked), asked)).toMatchObject({ phase: 'open', takesAnswers: true, enough: false, missing: 1, soon: false })
    expect(roundView(planned, at(asked), asked + 3 * HOUR).takesAnswers).toBe(false)
    expect(roundView({ ...planned, state: 'called_off' }, at(asked), asked).takesAnswers).toBe(false)
  })

  it('is one of a newer server when the state is unknown, and takes no answers', () => {
    expect(roundView({ ...planned, state: 'postponed' }, at(asked), asked)).toMatchObject({ phase: 'unknown', takesAnswers: false })
  })

  it('is up to who asked from 15 minutes before the start', () => {
    expect(roundView(planned, at(asked), asked + 3 * HOUR - 15 * 60_000 - 1).soon).toBe(false)
    expect(roundView(planned, at(asked), asked + 3 * HOUR - 15 * 60_000).soon).toBe(true)
  })

  it('tells nobody of its end after the start of a planned one, but does for one asked for now', () => {
    expect(roundView(planned, at(asked), asked + 3 * HOUR - 1).tellsOnEnd).toBe(true)
    expect(roundView(planned, at(asked), asked + 3 * HOUR).tellsOnEnd).toBe(false)
    expect(roundView({ ...planned, start_time: at(asked + 15 * 60_000) }, at(asked), asked + HOUR).tellsOnEnd).toBe(true)
  })

  it('shows at most eight places, and the rest as a number', () => {
    expect(places(1, 3)).toEqual({ shown: 1, more: 0, empty: 2 })
    expect(places(8, 8)).toEqual({ shown: 8, more: 0, empty: 0 })
    expect(places(9, 50)).toEqual({ shown: 7, more: 2, empty: 1 })
    expect(places(100, 3)).toEqual({ shown: 7, more: 93, empty: 0 })
    expect(places(0, 50)).toEqual({ shown: 0, more: 0, empty: 8 })
  })
})
