import { describe, it, expect } from 'vitest'
import { guestCodeFromPath, isGuestPath } from './guestPath'
import { savePendingRoute, consumePendingRoute } from './router'

describe('guestPath', () => {
  it('detects /j paths and ignores member paths', () => {
    expect(isGuestPath('/j')).toBe(true)
    expect(isGuestPath('/j/')).toBe(true)
    expect(isGuestPath('/j/x7Kp2mQa')).toBe(true)
    expect(isGuestPath('/join/community')).toBe(false)
    expect(isGuestPath('/c/general')).toBe(false)
    expect(isGuestPath('/')).toBe(false)
  })

  it('extracts valid link codes and rejects malformed paths', () => {
    expect(guestCodeFromPath('/j/x7Kp2mQa')).toBe('x7Kp2mQa')
    expect(guestCodeFromPath('/j/a_b-123/')).toBe('a_b-123')
    expect(guestCodeFromPath('/j/')).toBe('')
    expect(guestCodeFromPath('/j/a/b')).toBe('')
    expect(guestCodeFromPath(`/j/${'a'.repeat(65)}`)).toBe('')
    expect(guestCodeFromPath('/j/bad!code')).toBe('')
  })

  it('never stores a guest link path as a pending login route in sessionStorage', () => {
    const prev = window.location.pathname
    window.history.replaceState({}, '', '/j/SecretCode99')
    sessionStorage.clear()
    savePendingRoute()
    expect(consumePendingRoute()).toBeNull()
    expect(sessionStorage.length).toBe(0)
    window.history.replaceState({}, '', prev || '/')
  })
})
