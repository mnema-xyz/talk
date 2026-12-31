import { afterEach, describe, it, expect, vi } from 'vitest'
import { toRaw } from 'vue'
import { present } from '../../media-test.fixture'
import { installHarness, FakeAudioContext, fakeStream, setup } from './useWebRTC.harness.fixture'
import { DEAD_CAPTURE_MS, MAX_RECAPTURES } from './webrtc/rawSilence'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()
afterEach(() => { vi.useRealTimers(); FakeAudioContext.sample = 150; FakeAudioContext.rawSample = 0.05 })

const microphone = () => vi.mocked(navigator.mediaDevices.getUserMedia)
const SOON = 200

/** A page that is back in its Talk after a reload; its capture looks alive and delivers only zeros, as WebKit sometimes gives it. */
async function silentCall() {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const captures: MediaStream[] = []
  microphone().mockImplementation(async () => { const stream = fakeStream(); captures.push(stream); return stream })
  delivers(false)
  const call = setup()
  call.voice.noiseMode = 'off'
  call.voice.hangoverMs = 0
  await call.rtc.joinVoiceChannel('ch-1')
  const sentTrack = () => present(toRaw(present(call.voice.localAudioStream)).getAudioTracks()[0])
  return { ...call, captures, sentTrack }
}

function delivers(sound: boolean) {
  FakeAudioContext.sample = sound ? 180 : 128
  FakeAudioContext.rawSample = sound ? 0.3 : 0
}

describe('a microphone that delivers nothing from its first sample on', () => {
  it('is opened again, and the member is heard without doing anything', async () => {
    const { captures, sentTrack } = await silentCall()
    await vi.advanceTimersByTimeAsync(DEAD_CAPTURE_MS - SOON)
    expect(captures).toHaveLength(1)
    expect(sentTrack().enabled).toBe(false)
    await vi.advanceTimersByTimeAsync(2 * SOON)
    expect(captures).toHaveLength(2)
    delivers(true)
    await vi.advanceTimersByTimeAsync(SOON)
    expect(present(present(captures[0]).getAudioTracks()[0]).stop).toHaveBeenCalled()
    expect(present(present(captures[1]).getAudioTracks()[0]).stop).not.toHaveBeenCalled()
    expect(sentTrack().enabled).toBe(true)
  })

  it('is left alone once it has delivered anything, however long it is silent afterwards', async () => {
    const { captures } = await silentCall()
    FakeAudioContext.rawSample = 0.0005
    await vi.advanceTimersByTimeAsync(SOON)
    delivers(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(captures).toHaveLength(1)
  })

  it('is not opened again for ever when it really is silent; the next call tries afresh', async () => {
    const { rtc, captures } = await silentCall()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(captures).toHaveLength(1 + MAX_RECAPTURES)
    rtc.leaveVoiceChannel()
    await rtc.joinVoiceChannel('ch-1')
    await vi.advanceTimersByTimeAsync(DEAD_CAPTURE_MS + SOON)
    expect(captures).toHaveLength(1 + MAX_RECAPTURES + 2)
  })

  it('is asked for once while the browser takes its time to open it', async () => {
    const { captures } = await silentCall()
    microphone().mockClear()
    let answer: (stream: MediaStream) => void = () => {}
    microphone().mockImplementation(() => new Promise(resolve => { answer = resolve }))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(microphone()).toHaveBeenCalledTimes(1)
    const old = present(present(captures[0]).getAudioTracks()[0])
    expect(old.stop).not.toHaveBeenCalled()
    delivers(true)
    answer(fakeStream())
    await vi.advanceTimersByTimeAsync(SOON)
    expect(old.stop).toHaveBeenCalled()
  })

  it('stays closed for a muted member, who is heard as soon as they unmute', async () => {
    const { voice, captures, sentTrack } = await silentCall()
    voice.isMuted = true
    await vi.advanceTimersByTimeAsync(DEAD_CAPTURE_MS + SOON)
    expect(captures).toHaveLength(2)
    delivers(true)
    await vi.advanceTimersByTimeAsync(SOON)
    expect(sentTrack().enabled).toBe(false)
    voice.isMuted = false
    await vi.advanceTimersByTimeAsync(SOON)
    expect(sentTrack().enabled).toBe(true)
  })

  it('is not suspected while the browser says it is muted, or while the audio context does not run', async () => {
    const { captures } = await silentCall()
    const track = present(present(captures[0]).getAudioTracks()[0]) as unknown as { muted: boolean }
    track.muted = true
    await vi.advanceTimersByTimeAsync(20_000)
    track.muted = false
    present(FakeAudioContext.instances.at(-1)).moveTo('suspended')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(captures).toHaveLength(1)
  })
})
