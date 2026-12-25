// What a voice message's file says about itself, turned into what the player
// draws. A file without both fields, or with fields that make no sense, is an
// ordinary file.

import { t } from '../../i18n'
import type { MediaAttachment } from '../../types/domain'

const PEAK_BYTES = 64
/** As many bars as fit a phone's width; the peaks are folded into them. */
export const BAR_COUNT = 28
const BAR_MIN_PX = 4
const BAR_MAX_PX = 32

export type VoiceFile = { seconds: number; bars: number[] }

function peakBytes(base64: string): number[] | null {
  try {
    const raw = atob(base64)
    return raw.length === PEAK_BYTES ? Array.from(raw, c => c.charCodeAt(0)) : null
  } catch {
    return null
  }
}

/** Heights in pixels, each the loudest of its share of the peaks. */
function barHeights(peaks: number[]): number[] {
  return Array.from({ length: BAR_COUNT }, (_, i) => {
    const from = Math.floor(i * peaks.length / BAR_COUNT)
    const to = Math.floor((i + 1) * peaks.length / BAR_COUNT)
    const loudest = Math.max(...peaks.slice(from, to))
    return Math.round(BAR_MIN_PX + loudest / 255 * (BAR_MAX_PX - BAR_MIN_PX))
  })
}

export function voiceFile(att: MediaAttachment): VoiceFile | null {
  const { voice_ms: ms, voice_peaks: encoded } = att
  if (typeof ms !== 'number' || !(ms > 0) || !Number.isFinite(ms) || typeof encoded !== 'string') return null
  const peaks = peakBytes(encoded)
  return peaks ? { seconds: Math.max(1, Math.round(ms / 1000)), bars: barHeights(peaks) } : null
}

/** A length the way it is said aloud: "1 minute 5 seconds". */
export function spokenLength(seconds: number): string {
  const whole = Math.floor(seconds)
  const minutes = Math.floor(whole / 60)
  const rest = whole % 60
  const parts: string[] = []
  if (minutes) parts.push(t('voiceMessage.minutes', { count: minutes }))
  if (rest || !minutes) parts.push(t('voiceMessage.seconds', { count: rest }))
  return parts.join(' ')
}
