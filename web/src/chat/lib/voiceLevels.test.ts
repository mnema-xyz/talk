import { describe, expect, it } from 'vitest'
import { encodePeaks, LIVE_BARS, liveBars } from './voiceLevels'

const bytes = (levels: number[]) => Array.from(atob(encodePeaks(levels)), c => c.charCodeAt(0))

describe('the loudness that travels with a recording', () => {
  it.each([0, 1, 30, 64, 65, 2995])('is exactly 64 bytes for %i measured levels', count => {
    const levels = Array.from({ length: count }, (_, i) => (i % 10) / 10)
    expect(bytes(levels)).toHaveLength(64)
  })

  it('keeps the shape: the loudest moment is at the top, where it was', () => {
    const peaks = bytes([...Array.from({ length: 63 }, () => 0.1), 0.2])
    expect(peaks[63]).toBe(255)
    expect(peaks[0]).toBe(128)
  })

  it('does not lose a short loud moment in a long recording', () => {
    const levels = Array.from({ length: 2995 }, () => 0.1)
    levels[1500] = 0.8
    expect(bytes(levels).filter(b => b === 255)).toHaveLength(1)
  })

  it('does not draw the noise of a silent room as speech', () => {
    expect(Math.max(...bytes(Array.from({ length: 100 }, () => 0.002)))).toBeLessThan(20)
  })
})

describe('the bars of the running recording', () => {
  it('shows the newest levels, the newest last, and is flat before there are any', () => {
    expect(liveBars([])).toEqual(Array.from({ length: LIVE_BARS }, () => 4))
    const bars = liveBars([...Array.from({ length: 100 }, () => 0), 1])
    expect(bars).toHaveLength(LIVE_BARS)
    expect(bars.at(-1)).toBe(32)
    expect(bars.at(-2)).toBe(4)
  })
})
