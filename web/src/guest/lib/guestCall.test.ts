import { describe, it, expect, vi } from 'vitest'
import { createFixtureGuestCall, isInAppWithoutMic } from './guestCall'

describe('guestCall', () => {
  it('detects in-app browsers and missing getUserMedia', () => {
    expect(isInAppWithoutMic({ userAgent: 'Mozilla/5.0 Instagram 300.0', mediaDevices: { getUserMedia: vi.fn() } })).toBe(true)
    expect(isInAppWithoutMic({ userAgent: 'Mozilla/5.0 FBAV/400', mediaDevices: { getUserMedia: vi.fn() } })).toBe(true)
    expect(isInAppWithoutMic({ userAgent: 'Mozilla/5.0 Safari/605', mediaDevices: {} })).toBe(true)
    expect(isInAppWithoutMic({ userAgent: 'Mozilla/5.0 Chrome/130', mediaDevices: { getUserMedia: vi.fn() } })).toBe(false)
    expect(isInAppWithoutMic(undefined)).toBe(false)
  })

  it('has a fixture that grants, mutes, deafens and lets go like the call', async () => {
    const fx = createFixtureGuestCall({ micState: 'idle', soundBlocked: true }, 'granted')
    const seen: string[] = []
    const unsub = fx.subscribe(s => seen.push(s.micState))
    fx.toggleMute()
    expect(fx.state.muted).toBe(true)
    expect(await fx.requestMicrophone()).toBe('granted')
    fx.toggleMute()
    expect(fx.state.muted).toBe(true)
    fx.toggleDeafen()
    expect(fx.state.deafened).toBe(true)
    fx.toggleDeafen()
    expect(fx.state.deafened).toBe(false)
    fx.resumeSound()
    expect(fx.state.soundBlocked).toBe(false)
    fx.chooseListenOnly()
    expect(fx.state.micState).toBe('listen_only')
    fx.leave()
    unsub()
    expect(fx.state.micState).toBe('idle')
    expect(seen.length).toBeGreaterThan(0)
  })
})
