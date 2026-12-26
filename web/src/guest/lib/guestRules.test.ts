import { describe, it, expect } from 'vitest'
import { canRejoinEnd, canRetryEnd, endKindFromCheck, endKindFromEnterError, endKindFromSocketReason, endKindFromWait, proposedUsername, signupProblem } from './guestRules'

describe('guestRules', () => {
  it('maps invalid, full and empty checks to neutral end screens', () => {
    expect(endKindFromCheck({ valid: false })).toBe('link')
    expect(endKindFromCheck({ valid: true, state: 'full' })).toBe('full')
    expect(endKindFromCheck({ valid: true, state: 'empty' })).toBe('empty')
    expect(endKindFromCheck({ valid: true, state: 'open' })).toBeNull()
    expect(endKindFromCheck({ valid: true, ask: true })).toBeNull()
  })

  it('maps enter failures without leaking why a link failed', () => {
    expect(endKindFromEnterError(404, 'this link does not work any more')).toBe('link')
    expect(endKindFromEnterError(409, 'guest links are paused for now: try again later')).toBe('link')
    expect(endKindFromEnterError(409, 'it is full right now')).toBe('full')
    expect(endKindFromEnterError(409, 'nobody is in the Talk yet')).toBe('empty')
    expect(endKindFromEnterError(409, 'you are a member here')).toBeNull()
    expect(endKindFromEnterError(400, 'invalid name')).toBeNull()
  })

  it('maps socket end reasons and action flags', () => {
    expect(endKindFromSocketReason('removed')).toBe('removed')
    expect(endKindFromSocketReason('link_closed')).toBe('link_closed')
    expect(endKindFromSocketReason('left')).toBe('left')
    expect(endKindFromSocketReason('time_over')).toBe('time_over')
    expect(endKindFromSocketReason('nobody_here')).toBe('nobody_here')
    expect(endKindFromSocketReason('over')).toBe('over')
    expect(endKindFromSocketReason('unknown_future')).toBe('over')

    expect(canRetryEnd('full')).toBe(true)
    expect(canRetryEnd('empty')).toBe(true)
    expect(canRetryEnd('link')).toBe(false)
    expect(canRejoinEnd('left')).toBe(true)
    expect(canRejoinEnd('removed')).toBe(false)
    expect(canRejoinEnd('link_closed')).toBe(false)
  })

  it('says how a question at the door ended', () => {
    expect(endKindFromWait('no_answer')).toBe('no_answer')
    expect(endKindFromWait('closed')).toBe('link_closed')
    expect(endKindFromWait('full')).toBe('full')
    expect(canRetryEnd('no_answer')).toBe(true)
  })

  it.each([
    ['Max', 'max'], ['J\u00f6rg Gro\u00df', 'jorg_gross'], ['  Ana.. María! ', 'ana._maria'], ['.max.', 'max'], ['李雷', ''], ['X', ''], ['a'.repeat(40), 'a'.repeat(32)]
  ])('proposes for %j the username %j', (name, username) => {
    expect(proposedUsername(name)).toBe(username)
    if (username) expect(signupProblem(username, 'long-enough-1')).toBe('')
  })
})
