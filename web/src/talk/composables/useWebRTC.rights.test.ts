import { describe, it, expect, vi } from 'vitest'
import { nextTick } from 'vue'
import { PERMISSION_BITS } from '../../shared/lib/permissions'
import { usePermissionsStore } from '../../stores/permissions'
import { grantMic, installHarness, micRequests, setup } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

const ALL = PERMISSION_BITS.view_channel | PERMISSION_BITS.connect | PERMISSION_BITS.speak | PERMISSION_BITS.video

function grant(channelPermissions: number) {
  usePermissionsStore().info = { owner: false, permissions: 0, max_upload_mb: 50, role_ids: [], top_position: 0, catalog: [], channels: [{ channel_id: 'ch-1', permissions: channelPermissions }] }
}

// The server drops what a member may not send; the member's own state follows
// it for the whole call, whichever view is on screen (no Talk control bar here).
describe('what a call keeps running when a permission is taken away', () => {
  it('mutes the microphone when Speak is taken away and leaves it muted when it returns', async () => {
    grant(ALL)
    const { rtc, voice } = setup()
    voice.setChannel('ch-1')
    voice.isConnected = true
    void rtc
    await nextTick()
    expect(voice.isMuted).toBe(false)
    grant(ALL & ~PERMISSION_BITS.speak)
    await nextTick()
    expect(voice.isMuted).toBe(true)
    grant(ALL)
    await nextTick()
    expect(voice.isMuted).toBe(true)
  })

  it('stops the camera and the screen share when Video is taken away', async () => {
    grant(ALL)
    const { voice } = setup()
    voice.setChannel('ch-1')
    voice.isConnected = true
    voice.isCameraOn = true
    voice.isScreenSharing = true
    await nextTick()
    expect(voice.isCameraOn).toBe(true)
    grant(ALL & ~PERMISSION_BITS.video)
    await nextTick()
    expect(voice.isCameraOn).toBe(false)
    expect(voice.isScreenSharing).toBe(false)
  })
})

describe('what stops when only one of the media is running', () => {
  it('stops just the camera, or just the screen share, and nothing when neither runs', async () => {
    grant(ALL)
    const { voice } = setup()
    voice.setChannel('ch-1')
    voice.isConnected = true
    voice.isCameraOn = true
    await nextTick()
    grant(ALL & ~PERMISSION_BITS.video)
    await nextTick()
    expect(voice.isCameraOn).toBe(false)
    grant(ALL)
    await nextTick()
    voice.isScreenSharing = true
    grant(ALL & ~PERMISSION_BITS.video)
    await nextTick()
    expect(voice.isScreenSharing).toBe(false)
    grant(ALL)
    await nextTick()
    grant(ALL & ~PERMISSION_BITS.video)
    await nextTick()
    expect(voice.isCameraOn).toBe(false)
  })
})

describe('a browser that cannot build the audio graph', () => {
  it('still honours a mute carried over from the last call and push-to-talk', async () => {
    vi.stubGlobal('AudioContext', function NoAudioGraph() { throw new Error('no audio graph') })
    vi.stubGlobal('webkitAudioContext', undefined)
    try {
      const { rtc, voice } = setup()
      voice.isMuted = true
      const join = rtc.joinVoiceChannel('ch-1')
      const stream = await grantMic()
      await join
      const track = stream.getAudioTracks()[0]!
      await vi.waitFor(() => expect(track.enabled).toBe(false))
      voice.isMuted = false
      voice.inputMode = 'ptt'
      await vi.waitFor(() => expect(track.enabled).toBe(false))
      voice.isPttPressed = true
      await vi.waitFor(() => expect(track.enabled).toBe(true))
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('an unplugged microphone', () => {
  it('is captured again when the device list changes', async () => {
    const devices = Object.assign(new EventTarget(), {
      enumerateDevices: vi.fn().mockResolvedValue([]),
      getUserMedia: navigator.mediaDevices.getUserMedia,
    })
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices })
    const { rtc, voice } = setup()
    const join = rtc.joinVoiceChannel('ch-1')
    const stream = await grantMic()
    await join
    expect(voice.currentChannelId).toBe('ch-1')
    devices.dispatchEvent(new Event('devicechange'))
    await new Promise(r => setTimeout(r, 0))
    expect(micRequests).toHaveLength(0)

    ;(stream.getAudioTracks()[0] as { readyState: string }).readyState = 'ended'
    devices.dispatchEvent(new Event('devicechange'))
    await vi.waitFor(() => expect(micRequests.length).toBeGreaterThan(0))
  })
})
