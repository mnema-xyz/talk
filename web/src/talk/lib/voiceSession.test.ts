import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { save, recent, track, forget, STORAGE_KEY, RESUME_WINDOW_MS } from './voiceSession'

const open = { user: 'me', muted: false, deafened: false }
const pageGoesAway = () => window.dispatchEvent(new Event('pagehide'))

beforeEach(() => sessionStorage.clear())
afterEach(() => {
  forget()
  vi.useRealTimers()
})

describe('the note a page leaves for its own tab', () => {
  it('counts within the window', () => {
    save('ch-1', open, 1_000)
    expect(recent(1_000 + RESUME_WINDOW_MS - 1)).toEqual({ ...open, channelId: 'ch-1' })
  })

  it('does not count after the window and is removed', () => {
    save('ch-1', open, 1_000)
    expect(recent(1_000 + RESUME_WINDOW_MS + 1)).toBeNull()
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('is ignored when it is garbage or from the future', () => {
    for (const text of ['{not json', '7', '{"channelId":"ch-1"}', '{"ts":1}']) {
      sessionStorage.setItem(STORAGE_KEY, text)
      expect(recent()).toBeNull()
    }
    save('ch-1', open, Date.now() + 60_000)
    expect(recent()).toBeNull()
  })

  it('counts as muted and deafened when it does not say so clearly', () => {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ channelId: 'ch-1', ts: Date.now() }))
    expect(recent()).toEqual({ channelId: 'ch-1', user: null, muted: true, deafened: true })
  })

  it('is written as the page goes away, with the sound settings of that moment', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const self = { ...open }
    track('ch-4', () => self)
    vi.advanceTimersByTime(60_000) // a long call
    self.muted = true
    pageGoesAway()
    expect(recent()).toEqual({ user: 'me', channelId: 'ch-4', muted: true, deafened: false })
    expect(recent(60_000 + RESUME_WINDOW_MS + 1)).toBeNull()
  })

  it('does not exist while the call runs, so a duplicated tab copies nothing', () => {
    vi.useFakeTimers()
    save('ch-before', open)
    track('ch-5', () => open)
    vi.advanceTimersByTime(60_000)
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('is not left by a page whose call had ended', () => {
    track('ch-2', () => open)
    forget()
    pageGoesAway()
    expect(recent()).toBeNull()
  })

  it('is left for the last Talk only', () => {
    track('ch-1', () => open)
    track('ch-2', () => open)
    pageGoesAway()
    expect(recent()?.channelId).toBe('ch-2')
  })
})

describe('a browser that keeps no session storage', () => {
  it('has nothing to come back to, and says nothing', () => {
    const blocked = vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    expect(() => save('channel', open)).not.toThrow()
    expect(recent()).toBeNull()
    blocked.mockRestore()
  })
})
