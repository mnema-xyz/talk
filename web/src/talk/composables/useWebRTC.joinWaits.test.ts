import { describe, it, expect, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import * as voiceSession from '../lib/voiceSession'
import { grantMic, installHarness, setup } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

const microphone = { deviceId: 'mic', groupId: 'desk', kind: 'audioinput', label: 'Desk microphone', toJSON: () => ({}) } satisfies MediaDeviceInfo

/** Firefox answers enumerateDevices only while its window is in front; `answer` is the moment it comes to the front. */
function holdDeviceListBack() {
  let answer: (devices: MediaDeviceInfo[]) => void = () => {}
  vi.mocked(navigator.mediaDevices.enumerateDevices).mockReturnValue(new Promise(resolve => { answer = resolve }))
  return (devices: MediaDeviceInfo[]) => answer(devices)
}

describe('a join while the browser holds the device list back', () => {
  it('goes into the Talk, and the list follows when the browser gives it', async () => {
    const answer = holdDeviceListBack()
    const { rtc, voice, sent } = setup()
    const join = rtc.joinVoiceChannel('behind')
    await grantMic()
    await join
    expect(sent).toContainEqual({ type: 'voice_join', payload: { channel_id: 'behind', tab: expect.any(String), busy_reason: true } })
    expect(voice.localAudioStream).not.toBeNull()
    expect(voice.availableInputDevices).toEqual([])
    answer([microphone])
    await flushPromises()
    expect(voice.availableInputDevices).toEqual([microphone])
  })

  it('comes back into the Talk after a reload', async () => {
    holdDeviceListBack()
    const { rtc, chat, sent } = setup()
    vi.spyOn(chat, 'isVoiceChannel').mockReturnValue(true)
    voiceSession.save('behind')
    const resume = rtc.resumeVoiceSession()
    await grantMic()
    expect(await resume).toBe(true)
    expect(sent.filter(e => e.type === 'voice_join')).toHaveLength(1)
  })
})
