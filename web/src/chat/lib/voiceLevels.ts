// The loudness of a recording: 64 bytes that travel with it, and the bars that
// move while it is made. Both come from levels between 0 and 1 measured on the
// device.

export const PEAK_COUNT = 64
/** The bars of the running recording. */
export const LIVE_BARS = 28
const BAR_MIN_PX = 4
const BAR_MAX_PX = 32
/** A recording that never gets louder than this is silence; its noise is not drawn as speech. */
const QUIET = 0.05

/** The loudest level of each of `count` equal shares; with fewer levels than shares a level fills several. */
function loudest(levels: readonly number[], count: number): number[] {
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor(i * levels.length / count)
    const to = Math.max(from + 1, Math.floor((i + 1) * levels.length / count))
    return Math.max(0, ...levels.slice(from, to))
  })
}

/** Exactly 64 bytes, the loudest moment at 255 so that a quiet voice is seen too, as the base64 text the server takes. */
export function encodePeaks(levels: readonly number[]): string {
  const shares = loudest(levels, PEAK_COUNT)
  const top = Math.max(QUIET, ...shares)
  return btoa(String.fromCharCode(...shares.map(level => Math.round(Math.min(1, level / top) * 255))))
}

/** Heights in pixels of the newest levels, the newest at the end; quiet until there are enough. */
export function liveBars(levels: readonly number[]): number[] {
  const newest = levels.slice(-LIVE_BARS)
  const padded = [...Array.from({ length: LIVE_BARS - newest.length }, () => 0), ...newest]
  // A normal speaking voice peaks around a third of the full scale.
  return padded.map(level => Math.round(BAR_MIN_PX + Math.min(1, level * 3) * (BAR_MAX_PX - BAR_MIN_PX)))
}
