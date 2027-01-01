import { afterEach, describe, it, expect, vi } from 'vitest'
import { toRaw } from 'vue'
import { present } from '../../media-test.fixture'
import { useToastStore } from '../../stores/toast'
import { installHarness, FakeAudioContext, fakeStream, setup } from './useWebRTC.harness.fixture'
import { suppressor } from './useWebRTC.noiseSuppressor.fixture'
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

const trackOf = (stream: MediaStream | undefined) => present(present(stream).getAudioTracks()[0])
const devicesAsked = () => microphone().mock.calls.map(([asked]) => ((asked?.audio as MediaTrackConstraints).deviceId as { exact: string } | undefined)?.exact)

/** From now on the browser answers a request for a microphone only when told to. */
function unanswered() {
  const open: { resolve: (stream: MediaStream) => void, reject: (err: unknown) => void }[] = []
  microphone().mockImplementation(() => new Promise((resolve, reject) => { open.push({ resolve, reject }) }))
  return open
}

/** From now on the browser opens every microphone at once. */
function answered() {
  const captures: MediaStream[] = []
  microphone().mockClear()
  microphone().mockImplementation(async () => { const stream = fakeStream(); captures.push(stream); return stream })
  return captures
}

describe('while a dead microphone is opened again', () => {
  /** The page has asked for the microphone again, and the browser has not answered yet. */
  async function reopening() {
    const call = await silentCall()
    const open = unanswered()
    await vi.advanceTimersByTimeAsync(DEAD_CAPTURE_MS + SOON)
    const request = present(open[0])
    const choose = (device: string) => {
      call.voice.selectedInputDeviceId = device
      void call.rtc.applyAudioSettings()
      return vi.advanceTimersByTimeAsync(SOON)
    }
    return { ...call, request, choose, silent: trackOf(call.captures[0]) }
  }

  it('another microphone the member chooses is used at once, and the late answer changes nothing', async () => {
    const { request, choose, silent } = await reopening()
    const chosen = answered()
    await choose('headset')
    expect(devicesAsked()).toEqual(['headset'])
    expect(silent.stop).toHaveBeenCalled()
    const late = fakeStream()
    request.resolve(late)
    await vi.advanceTimersByTimeAsync(SOON)
    expect(trackOf(late).stop).toHaveBeenCalled()
    expect(trackOf(chosen[0]).stop).not.toHaveBeenCalled()
  })

  it('a call that was left meanwhile opens no microphone', async () => {
    const { rtc, voice, request } = await reopening()
    rtc.leaveVoiceChannel()
    const late = fakeStream()
    request.resolve(late)
    await vi.advanceTimersByTimeAsync(SOON)
    expect(trackOf(late).stop).toHaveBeenCalled()
    expect(voice.localAudioStream).toBeNull()
  })

  it('leaving lets the late answer go, and in the next call another microphone can be chosen', async () => {
    const { rtc, request, choose } = await reopening()
    rtc.leaveVoiceChannel()
    const opened = answered()
    await rtc.joinVoiceChannel('ch-1')
    await choose('headset')
    expect(devicesAsked()).toEqual([undefined, 'headset'])
    const late = fakeStream()
    request.resolve(late)
    await vi.advanceTimersByTimeAsync(SOON)
    expect(trackOf(late).stop).toHaveBeenCalled()
    expect(trackOf(opened[1]).stop).not.toHaveBeenCalled()
  })

  it('a microphone the member has just chosen wins, even if the browser opens it last', async () => {
    const { request, choose, silent } = await reopening()
    const open = unanswered()
    await choose('headset')
    const late = fakeStream(), chosen = fakeStream()
    request.resolve(late)
    await vi.advanceTimersByTimeAsync(SOON)
    expect(trackOf(late).stop).toHaveBeenCalled()
    expect(silent.stop).not.toHaveBeenCalled()
    present(open[0]).resolve(chosen)
    await vi.advanceTimersByTimeAsync(SOON)
    expect(silent.stop).toHaveBeenCalled()
    expect(trackOf(chosen).stop).not.toHaveBeenCalled()
  })

  it('a microphone chosen during the exchange itself follows it, and the member keeps one', async () => {
    const { voice, request, choose } = await reopening()
    const lost = vi.spyOn(useToastStore(), 'error')
    let filterReady: (node: null) => void = () => {}
    suppressor.supported = true
    suppressor.create = () => new Promise(resolve => { filterReady = resolve })
    voice.noiseMode = 'ai'
    request.resolve(fakeStream())
    await vi.advanceTimersByTimeAsync(SOON)
    const chosen = answered()
    voice.noiseMode = 'off'
    await choose('headset')
    filterReady(null)
    await vi.advanceTimersByTimeAsync(SOON)
    expect(trackOf(chosen.at(-1)).stop).not.toHaveBeenCalled()
    expect(voice.localAudioStream).not.toBeNull()
    expect(lost).not.toHaveBeenCalled()
  })

  it('the one in use stays when it begins to deliver', async () => {
    const { request, silent, sentTrack } = await reopening()
    delivers(true)
    await vi.advanceTimersByTimeAsync(SOON)
    const late = fakeStream()
    request.resolve(late)
    await vi.advanceTimersByTimeAsync(SOON)
    expect(trackOf(late).stop).toHaveBeenCalled()
    expect(silent.stop).not.toHaveBeenCalled()
    expect(sentTrack().enabled).toBe(true)
  })

  it.each(['NotAllowedError', 'NotReadableError', 'NotFoundError'])('a refusal (%s) is not told and changes nothing', async (name) => {
    const { voice, request, silent, sentTrack } = await reopening()
    const toasts = useToastStore(), told = [vi.spyOn(toasts, 'error'), vi.spyOn(toasts, 'info')]
    const further = answered()
    voice.selectedInputDeviceId = 'headset'
    request.reject(new DOMException('', name))
    await vi.advanceTimersByTimeAsync(5000)
    for (const message of told) expect(message).not.toHaveBeenCalled()
    expect(further).toHaveLength(0)
    expect(voice.selectedInputDeviceId).toBe('headset')
    expect(silent.stop).not.toHaveBeenCalled()
    delivers(true)
    await vi.advanceTimersByTimeAsync(SOON)
    expect(sentTrack().enabled).toBe(true)
  })
})
