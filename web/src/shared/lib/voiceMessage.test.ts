import { beforeEach, describe, expect, it } from 'vitest'
import { setLocale, t } from '../../i18n'
import { peaksOf, voiceAttachment } from '../voiceMessage.fixture'
import { BAR_COUNT, spokenLength, voiceFile } from './voiceMessage'

beforeEach(() => setLocale('en'))

describe('which files are voice messages', () => {
  it('takes a file with its length and 64 loudness bytes', () => {
    const voice = voiceFile(voiceAttachment({ voice_ms: 41_600, voice_peaks: peaksOf(Array.from({ length: 64 }, () => 255)) }))
    expect(voice?.seconds).toBe(42)
    expect(voice?.bars).toHaveLength(BAR_COUNT)
    expect(new Set(voice?.bars)).toEqual(new Set([32]))
  })

  it('draws silence low and keeps the loudest of each share', () => {
    const peaks = Array.from({ length: 64 }, () => 0)
    peaks[63] = 255
    const bars = voiceFile(voiceAttachment({ voice_peaks: peaksOf(peaks) }))?.bars
    expect(bars?.[0]).toBe(4)
    expect(bars?.at(-1)).toBe(32)
  })

  it.each([
    ['no length', 'voice_ms'],
    ['no peaks', 'voice_peaks']
  ] as const)('leaves a file with %s a file', (_, key) => {
    const att = voiceAttachment()
    delete att[key]
    expect(voiceFile(att)).toBeNull()
  })

  it.each([
    ['a length of zero', { voice_ms: 0 }],
    ['an endless length', { voice_ms: Infinity }],
    ['63 peaks', { voice_peaks: peaksOf(Array.from({ length: 63 }, () => 1)) }],
    ['65 peaks', { voice_peaks: peaksOf(Array.from({ length: 65 }, () => 1)) }],
    ['peaks that are not base64', { voice_peaks: '%%%' }]
  ])('leaves a file with %s a file', (_, over) => {
    expect(voiceFile(voiceAttachment(over))).toBeNull()
  })

  it('says a length in words, in both languages', () => {
    expect(spokenLength(0, t)).toBe('0 seconds')
    expect(spokenLength(61.9, t)).toBe('1 minute 1 second')
    expect(spokenLength(120, t)).toBe('2 minutes')
    setLocale('de')
    expect(spokenLength(61, t)).toBe('1 Minute 1 Sekunde')
  })
})
