import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { momentNow, msSince } from './moment'

describe('how long ago a moment was', () => {
  let mono = 0
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 })
    mono = 5000
    vi.spyOn(performance, 'now').mockImplementation(() => mono)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })
  const pass = (monoMs: number, wallMs: number) => {
    mono += monoMs
    vi.setSystemTime(Date.now() + wallMs)
  }

  it('is what both clocks say, and the longer of the two when they differ a little', () => {
    const then = momentNow()
    pass(12_000, 12_400)
    expect(msSince(then)).toBe(12_400)
    pass(1000, 0)
    expect(msSince(then)).toBe(13_000)
  })

  it.each([
    ['the device slept and the monotonic clock stood still', 1500, 3_600_000],
    ['the wall clock was set back', 20_000, -3_600_000],
    ['the wall clock was set forward', 1000, 60_000],
    ['the device slept and its clock was set back at the wake', 1500, -480_000],
  ])('cannot be told when %s', (_name, monoMs, wallMs) => {
    const then = momentNow()
    pass(monoMs, wallMs)
    expect(msSince(then)).toBe(Infinity)
  })
})
