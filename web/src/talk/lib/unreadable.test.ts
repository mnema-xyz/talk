import { describe, expect, it } from 'vitest'
import { cutOff, LOST_AFTER_MS, noticeDue, NOTICE_AFTER_MS, REBUILDING_AFTER_MS, unreadableState } from './unreadable'

describe('how far along a member whose frames do not open is', () => {
  it('is nothing for a member the call has no complaint about', () => {
    expect(unreadableState(undefined, 1_000_000)).toBeNull()
  })

  it('stays quiet through an ordinary key change, says the connection is rebuilt, and stops saying so after 30 s', () => {
    expect(unreadableState(0, REBUILDING_AFTER_MS - 1)).toBeNull()
    expect(unreadableState(0, REBUILDING_AFTER_MS)).toBe('rebuilding')
    expect(unreadableState(0, LOST_AFTER_MS - 1)).toBe('rebuilding')
    expect(unreadableState(0, LOST_AFTER_MS)).toBe('lost')
    expect(unreadableState(0, LOST_AFTER_MS * 10)).toBe('lost')
  })

  it('counts a member towards the notice from 15 s on', () => {
    expect(noticeDue(undefined, 1e6)).toBe(false)
    expect(noticeDue(0, NOTICE_AFTER_MS - 1)).toBe(false)
    expect(noticeDue(0, NOTICE_AFTER_MS)).toBe(true)
  })
})

describe('whether the fault is on my side', () => {
  it('is only when more than half of those who send sound do not arrive', () => {
    expect(cutOff(0, 0)).toBe(false)
    expect(cutOff(1, 1)).toBe(true) // the only other member
    expect(cutOff(2, 2)).toBe(true) // cut off in a Talk of three
    expect(cutOff(1, 2)).toBe(false) // half: the one who still hears someone is not the cut-off one
    expect(cutOff(1, 4)).toBe(false) // one hostile member of five
    expect(cutOff(2, 4)).toBe(false) // two hostile members of five
    expect(cutOff(3, 4)).toBe(true)
  })
})
