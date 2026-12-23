import { describe, it, expect, vi } from 'vitest'
import { installHarness, installRecordingCall, joined } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

// The call knows which members' frames do not open; the voice store shows it to the tiles (talk/lib/unreadable.ts).
describe('the members the call cannot hear', () => {
  it('reach the voice store while in the Talk and are gone when it is left', async () => {
    const call = installRecordingCall()
    const { rtc, voice } = await joined()
    call.reportUnreadable(new Map([['alice', 1234]]))
    await vi.waitFor(() => expect(voice.unreadableSince).toEqual({ alice: 1234 }), { timeout: 3000 })
    call.reportUnreadable(new Map())
    await vi.waitFor(() => expect(voice.unreadableSince).toEqual({}), { timeout: 3000 })
    call.reportUnreadable(new Map([['bob', 99]]))
    await vi.waitFor(() => expect(voice.unreadableSince).toEqual({ bob: 99 }), { timeout: 3000 })
    rtc.leaveVoiceChannel()
    await vi.waitFor(() => expect(voice.unreadableSince).toEqual({}))
  })
})
