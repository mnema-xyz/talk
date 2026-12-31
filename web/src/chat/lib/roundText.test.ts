import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setLocale } from '../../i18n'
import { fixtureId } from '../../test-fixtures.fixture'
import { nameList, roundStatus, roundTime } from './roundText'
import { roundView } from './rounds'

const ASKED = '2026-10-22T16:00:00Z'
const START = '2026-10-22T19:00:00Z'
const zone = process.env.TZ
beforeEach(() => { process.env.TZ = 'Europe/Berlin' })
afterEach(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone })

function said(state: string, inCount: number, needed: number, { asked = false, at = ASKED } = {}): string {
  const round = { start_time: START, closes_at: '2026-10-22T21:00:00Z', needed, in: Array.from({ length: inCount }, (_, i) => fixtureId(i + 1)), state }
  const now = Date.parse(at)
  return roundStatus(round, roundView(round, ASKED, now), { asked, asker: 'Anna', now })
}

describe('the sentence on the card', () => {
  it('says how it stands in German', () => {
    setLocale('de')
    expect(said('open', 1, 3)).toBe('1 von 3 dabei')
    expect(said('open', 3, 3)).toBe('Ihr seid genug. In 3 Stunden geht es los.')
    expect(said('open', 4, 3, { at: '2026-10-22T18:59:00Z' })).toBe('Ihr seid genug. In 1 Minute geht es los.')
    expect(said('open', 3, 3, { at: START })).toBe('Ihr seid genug. Es geht los.')
    expect(said('open', 3, 3, { at: '2026-10-22T19:30:00Z' })).toBe('Ihr seid genug. Es hat schon angefangen.')
    expect(said('too_few', 2, 3)).toBe('Diesmal waren es zu wenige (2 von 3).')
    expect(said('called_off', 1, 3)).toBe('Anna hat die Runde abgesagt.')
    expect(said('called_off', 1, 3, { asked: true })).toBe('Du hast die Runde abgesagt.')
    expect(said('over', 3, 3)).toBe('Vorbei. 3 von 3 waren dabei.')
    expect(said('over', 1, 1)).toBe('Vorbei. 1 von 1 war dabei.')
    expect(said('over', 5, 3)).toBe('Vorbei. 5 waren dabei.')
  })

  it('leaves the decision to who asked, close to the start only', () => {
    setLocale('de')
    const late = '2026-10-22T18:45:00Z'
    expect(said('open', 2, 3, { asked: true })).toBe('2 von 3 dabei')
    expect(said('open', 2, 3, { asked: true, at: late })).toBe('Es fehlt noch 1. Trotzdem starten?')
    expect(said('open', 1, 3, { asked: true, at: late })).toBe('Es fehlen noch 2. Trotzdem starten?')
    expect(said('open', 0, 3, { asked: true, at: late })).toBe('Bisher ist niemand dabei.')
    expect(said('open', 2, 3, { at: late })).toBe('2 von 3 dabei')
  })

  it('only counts in a state it does not know, also beyond what was needed', () => {
    setLocale('en')
    expect(said('postponed', 2, 3)).toBe('2 of 3 in')
    expect(said('postponed', 5, 3)).toBe('5 in')
    expect(said('open', 3, 3)).toBe('That’s enough people. It starts in 3 hours.')
  })
})

describe('the time of a round', () => {
  const at = (start: string, now: string) => roundTime(start, new Date(now))

  it('is the day and time of the reader\'s own zone, over midnight', () => {
    setLocale('de')
    expect(at(START, ASKED)).toBe('Heute 21:00')
    expect(at('2026-10-22T22:30:00Z', ASKED)).toBe('Morgen 00:30')
    expect(at('2026-10-22T22:30:00Z', '2026-10-22T22:01:00Z')).toBe('Heute 00:30')
    process.env.TZ = 'America/New_York'
    setLocale('en')
    expect(at('2026-10-22T22:30:00Z', ASKED)).toBe('Today 6:30 PM')
  })

  it('stays right on the days the clock changes', () => {
    setLocale('de')
    expect(at('2026-03-29T19:00:00Z', '2026-03-28T20:00:00Z')).toBe('Morgen 21:00')
    expect(at('2026-03-30T19:00:00Z', '2026-03-29T20:00:00Z')).toBe('Morgen 21:00')
    expect(at('2026-10-25T20:00:00Z', '2026-10-24T20:00:00Z')).toBe('Morgen 21:00')
    expect(at('2026-10-24T19:00:00Z', '2026-10-25T21:00:00Z')).toBe('Gestern 21:00')
  })
})

it('lists names as a sentence has them and counts the rest', () => {
  setLocale('de')
  expect(nameList(['Ben'], 3)).toBe('Ben')
  expect(nameList(['Ben', 'Max', 'Pia'], 3)).toBe('Ben, Max und Pia')
  expect(nameList(['Ben', 'Max', 'Pia', 'Tom', 'Udo'], 3)).toBe('Ben, Max, Pia und 2 weitere')
})
