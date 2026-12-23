import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { save, recent, track, forget, STORAGE_KEY, LAST_JOIN_KEY, RESUME_WINDOW_MS } from './voiceSession'
import { present } from '../../media-test.fixture'

const open = { user: 'me', muted: false, deafened: false }
const pageGoesAway = () => window.dispatchEvent(new Event('pagehide'))

beforeEach(() => { sessionStorage.clear(); localStorage.clear() })
afterEach(() => {
  forget()
  vi.useRealTimers()
})

describe('the note a page leaves for its own tab', () => {
  it('counts within the window', () => {
    save('ch-1', open, null, 1_000)
    expect(recent(1_000 + RESUME_WINDOW_MS - 1)).toEqual({ ...open, channelId: 'ch-1' })
  })

  it('does not count after the window and is removed', () => {
    save('ch-1', open, null, 1_000)
    expect(recent(1_000 + RESUME_WINDOW_MS + 1)).toBeNull()
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('is ignored when it is garbage or from the future', () => {
    for (const text of ['{not json', '7', '{"channelId":"ch-1"}', '{"ts":1}']) {
      sessionStorage.setItem(STORAGE_KEY, text)
      expect(recent()).toBeNull()
    }
    save('ch-1', open, null, Date.now() + 60_000)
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

describe('the note of a tab the member has moved on from', () => {
  const closedTab = () => {
    track('ch-1', () => open)
    pageGoesAway()
    return present(sessionStorage.getItem(STORAGE_KEY))
  }

  it('counts for nothing once another tab was in a Talk, also after that call ended', () => {
    const note = closedTab()
    track('ch-2', () => open)
    forget()
    sessionStorage.setItem(STORAGE_KEY, note)
    expect(recent()).toBeNull()
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('counts for nothing when the browser forgot who joined last', () => {
    closedTab()
    localStorage.removeItem(LAST_JOIN_KEY)
    expect(recent()).toBeNull()
  })

  it('still counts for the tab of the call after a second tab tried to join and was refused', () => {
    track('ch-1', () => open)
    localStorage.setItem(LAST_JOIN_KEY, 'the join of the second tab, which the server refused')
    pageGoesAway()
    expect(recent()?.channelId).toBe('ch-1')
  })

  it('counts for nothing when a later join found the storage full', () => {
    const note = closedTab()
    const full = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    track('ch-2', () => open)
    forget()
    full.mockRestore()
    sessionStorage.setItem(STORAGE_KEY, note)
    expect(recent()).toBeNull()
  })

  it('goes when the page comes back from the back/forward cache with its call', () => {
    closedTab()
    window.dispatchEvent(new Event('pageshow'))
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull()
  })
})

describe('a browser that keeps no storage', () => {
  it('joins all the same when it cannot note the join', () => {
    const blocked = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    expect(() => track('ch-1', () => open)).not.toThrow()
    pageGoesAway()
    expect(recent()).toBeNull()
    blocked.mockRestore()
  })

  it('has nothing to come back to, and says nothing', () => {
    const blocked = vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    expect(() => save('channel', open)).not.toThrow()
    expect(recent()).toBeNull()
    blocked.mockRestore()
  })
})
