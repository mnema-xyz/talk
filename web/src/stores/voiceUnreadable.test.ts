import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useVoiceStore } from './voice'
import { monotonicNow } from '../lib/media/clock'
import { HEARD_AGAIN_MS } from './voice/unreadable'

beforeEach(() => setActivePinia(createPinia()))

describe('the members whose frames arrive but do not open', () => {
  it('keeps what the call reports, leaves the object alone when nothing changed, and forgets it with the call', () => {
    const voice = useVoiceStore()
    voice.setUnreadableSince({ a: 1000, b: 2000 })
    const kept = voice.unreadableSince
    expect(kept).toEqual({ a: 1000, b: 2000 })
    voice.setUnreadableSince({ b: 2000, a: 1000 })
    expect(voice.unreadableSince).toBe(kept)
    voice.setUnreadableSince({ a: 1000 })
    expect(voice.unreadableSince).toEqual({ a: 1000 })
    voice.disconnect()
    expect(voice.unreadableSince).toEqual({})
  })
})

describe('what the member did about them', () => {
  it('is remembered while they are reported and for a while after, then forgotten as heard again', () => {
    vi.useFakeTimers()
    try {
      const voice = useVoiceStore()
      voice.setUnreadableSince({ a: monotonicNow() })
      voice.handleUnreadable(['a'], { closed: true })
      voice.handleUnreadable(['a'], { tried: true })
      expect(voice.unreadableHandled['a']).toMatchObject({ closed: true, tried: true })
      // A rejoin leaves the report empty for a while: what was done stays.
      voice.disconnect()
      vi.advanceTimersByTime(HEARD_AGAIN_MS - 1000)
      voice.setUnreadableSince({})
      expect(voice.unreadableHandled['a']).toBeDefined()
      vi.advanceTimersByTime(2000)
      voice.setUnreadableSince({})
      expect(voice.unreadableHandled).toEqual({})
    } finally {
      vi.useRealTimers()
    }
  })
})
