import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clock } from './clock'
import { Hearing } from './hearing'

let now = 0
beforeEach(() => { now = 50_000; vi.spyOn(clock, 'now').mockImplementation(() => now) })
afterEach(() => { vi.restoreAllMocks() })

const counts = (opened: number, unreadable: number) => ({ opened, unreadable })
const since = (hearing: Hearing) => Object.fromEntries(hearing.since())

describe('whose frames arrive and do not open', () => {
  it('names a member since the first such frame, until one opens', () => {
    const hearing = new Hearing()
    hearing.note({ ben: counts(0, 3), cleo: counts(5, 1), dora: counts(0, 0) })
    now += 20_000
    hearing.note({ ben: counts(0, 1) })
    expect(since(hearing)).toEqual({ ben: 50_000 })
    hearing.note({ ben: counts(1, 7) })
    expect(since(hearing)).toEqual({})
  })

  it('keeps a member through a pause between words, and forgets who has been quiet for longer', () => {
    const hearing = new Hearing()
    hearing.note({ ben: counts(0, 1) })
    now += 30_000
    expect(since(hearing)).toEqual({ ben: 50_000 })
    now += 1
    expect(since(hearing)).toEqual({})
    hearing.note({ ben: counts(0, 1) })
    expect(since(hearing)).toEqual({ ben: 80_001 })
  })

  it('starts over when the keys are of another group', () => {
    const hearing = new Hearing()
    hearing.note({ ben: counts(0, 1) })
    hearing.clear()
    expect(since(hearing)).toEqual({})
  })
})
