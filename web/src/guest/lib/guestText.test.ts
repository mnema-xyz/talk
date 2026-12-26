import { describe, it, expect } from 'vitest'
import {
  createNonce,
  formatElapsed,
  formatGuestTimestamp,
  initialsOf,
  isImageMime,
  memberToneIndex,
  parseRuleItems,
  tokenizeGuestText
} from './guestText'

describe('guestText', () => {
  it('tokenizes formatting, links and custom emoji without HTML sinks', () => {
    const emojiId = '11111111-2222-3333-4444-555555555555'
    const tokens = tokenizeGuestText(`Hi **Max** *now* ~~old~~ \`code\` <:wave:${emojiId}> https://example.com/a.`)
    expect(tokens).toEqual([
      { kind: 'text', value: 'Hi ' },
      { kind: 'bold', value: 'Max' },
      { kind: 'text', value: ' ' },
      { kind: 'italic', value: 'now' },
      { kind: 'text', value: ' ' },
      { kind: 'strike', value: 'old' },
      { kind: 'text', value: ' ' },
      { kind: 'code', value: 'code' },
      { kind: 'text', value: ' ' },
      { kind: 'emoji', name: ':wave:', src: `/api/guest/emoji/${emojiId}` },
      { kind: 'text', value: ' ' },
      { kind: 'link', href: 'https://example.com/a', label: 'https://example.com/a' },
      { kind: 'text', value: '.' }
    ])
    // Unsafe schemes remain plain text.
    expect(tokenizeGuestText('javascript:alert(1)')).toEqual([{ kind: 'text', value: 'javascript:alert(1)' }])
  })

  it('parses rules, initials, tones, timestamps, elapsed timers, nonces and image MIME types', () => {
    expect(parseRuleItems('1. Be kind.\n- No spam.\n\n3) Stay calm.')).toEqual(['Be kind.', 'No spam.', 'Stay calm.'])
    expect(initialsOf('Anna Vogt')).toBe('AV')
    expect(initialsOf('Max')).toBe('M')
    expect(initialsOf('   ')).toBe('?')
    expect(memberToneIndex('user-1')).toBeGreaterThanOrEqual(0)
    expect(memberToneIndex('user-1')).toBeLessThan(4)
    expect(formatElapsed(768)).toBe('12:48')
    expect(formatElapsed(3665)).toBe('1:01:05')
    expect(formatElapsed(-5)).toBe('0:00')

    const now = new Date('2026-12-25T12:00:00Z')
    expect(formatGuestTimestamp('2026-12-25T10:30:00Z', 'en', now)).toBeTruthy()
    expect(formatGuestTimestamp('2026-12-22T10:30:00Z', 'en', now)).toBe('Tuesday')
    expect(formatGuestTimestamp('2026-12-18T10:30:00Z', 'en', now)).toBe('Dec 18')
    expect(formatGuestTimestamp('bad-date', 'en', now)).toBe('')
    expect(createNonce()).toMatch(/^[0-9a-f-]{36}$/)
    expect(isImageMime('image/png')).toBe(true)
    expect(isImageMime('application/pdf')).toBe(false)
  })
})
