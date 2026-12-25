import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { present } from '../../media-test.fixture'
import { t } from '../../i18n'
import { useToastStore } from '../../stores/toast'
import { FakeAudioContext, grantMic, installHarness, joined } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

function show(state: DocumentVisibilityState) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  document.dispatchEvent(new Event('visibilitychange'))
}
beforeEach(() => { show('visible') })
afterEach(() => {
  vi.useRealTimers()
  show('visible')
})

const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000)
/** What the capture gives from now on: the noise of a room, or digital silence. */
const room = () => { FakeAudioContext.rawSample = 0.01 }
const nothing = () => { FakeAudioContext.rawSample = 0 }

/** A member who has been speaking for some seconds, with the page in front. */
async function speaking() {
  // Only the clock and the tick of the speaking detection: joining itself waits for real time.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const call = await joined()
  room()
  await seconds(5)
  const marks = () => call.sent.filter(event => event.type === 'voice_mute_state').map(event => (event.payload as { muted: boolean }).muted)
  const before = marks().length
  const track = () => present(call.mic.getAudioTracks()[0])
  return { ...call, track, marks: () => marks().slice(before) }
}
const notices = (key: string) => useToastStore().toasts.filter(toast => toast.text === t(key)).length

describe('a member whose page is not in front', () => {
  it('counts as muted while the phone gives the microphone away, and is told so on coming back', async () => {
    const { marks } = await speaking()
    show('hidden')
    await seconds(9)
    expect(marks()).toEqual([])
    nothing()
    await seconds(4)
    expect(marks()).toEqual([true])
    await seconds(60)
    show('visible')
    await seconds(1)
    expect(marks()).toEqual([true, false])
    expect(notices('voice.unheardAway')).toBe(1)
    // The phone takes its time to give the microphone back; nothing is wrong with the input device.
    await seconds(5)
    room()
    await seconds(30)
    expect(marks()).toEqual([true, false])
    expect(notices('audio.noAudioDetectedToast')).toBe(0)
  })

  it('counts as muted at once when the track says that it is muted', async () => {
    const { marks, track } = await speaking()
    show('hidden')
    Object.assign(track(), { muted: true })
    await seconds(1)
    expect(marks()).toEqual([true])
    Object.assign(track(), { muted: false })
    show('visible')
    await seconds(1)
    expect(marks()).toEqual([true, false])
    expect(notices('voice.unheardAway')).toBe(1)
  })

  it('is told also when the sound is back an instant before the page is', async () => {
    const { marks, track } = await speaking()
    show('hidden')
    Object.assign(track(), { muted: true })
    await seconds(5)
    Object.assign(track(), { muted: false })
    await seconds(0.1)
    show('visible')
    await seconds(1)
    expect(marks()).toEqual([true, false])
    expect(notices('voice.unheardAway')).toBe(1)
  })

  it('stays as it is where the browser goes on recording', async () => {
    const { marks } = await speaking()
    show('hidden')
    await seconds(300)
    show('visible')
    await seconds(1)
    expect(marks()).toEqual([])
    expect(notices('voice.unheardAway')).toBe(0)
  })

  it('stays as it is with a microphone that is silent between words by itself', async () => {
    const { marks } = await speaking()
    nothing()
    await seconds(2)
    room()
    await seconds(2)
    show('hidden')
    nothing()
    await seconds(60)
    show('visible')
    await seconds(1)
    expect(marks()).toEqual([])
    expect(notices('voice.unheardAway')).toBe(0)
  })

  it('stays muted when the member muted the microphone, and hears nothing about it', async () => {
    const { voice, marks } = await speaking()
    voice.toggleMute()
    show('hidden')
    nothing()
    await seconds(30)
    show('visible')
    await seconds(1)
    expect(marks()).toEqual([true])
    expect(voice.isMuted).toBe(true)
    expect(notices('voice.unheardAway')).toBe(0)
  })

  it('stays muted after coming back when the member muted the microphone meanwhile', async () => {
    const { voice, marks } = await speaking()
    show('hidden')
    nothing()
    await seconds(10)
    voice.toggleMute()
    show('visible')
    await seconds(1)
    expect(marks().at(-1)).toBe(true)
  })

  it('counts as muted again when it goes before the microphone was back', async () => {
    const { marks } = await speaking()
    show('hidden')
    nothing()
    await seconds(10)
    show('visible')
    await seconds(2)
    show('hidden')
    await seconds(10)
    expect(marks()).toEqual([true, false, true])
  })

  it('counts as muted again although the microphone stuttered as it was given back', async () => {
    const { marks } = await speaking()
    show('hidden')
    nothing()
    await seconds(10)
    show('visible')
    room()
    await seconds(1)
    nothing()
    await seconds(1.5)
    room()
    await seconds(10)
    show('hidden')
    nothing()
    await seconds(10)
    expect(marks()).toEqual([true, false, true])
  })

  it('takes no mark and no notice into the next Talk', async () => {
    const { rtc, sent } = await speaking()
    show('hidden')
    nothing()
    await seconds(10)
    rtc.leaveVoiceChannel()
    show('visible')
    room()
    const join = rtc.joinVoiceChannel('next')
    await grantMic()
    await join
    await seconds(1)
    expect(sent.filter(event => event.type === 'voice_mute_state').at(-1)?.payload).toEqual({ muted: false, deafened: false })
    expect(notices('voice.unheardAway')).toBe(0)
  })

  it('gets a microphone again when the phone ended the capture meanwhile', async () => {
    const { track } = await speaking()
    const asked = vi.mocked(navigator.mediaDevices.getUserMedia)
    const before = asked.mock.calls.length
    show('hidden')
    Object.assign(track(), { readyState: 'ended' })
    nothing()
    await seconds(10)
    expect(asked).toHaveBeenCalledTimes(before)
    show('visible')
    await seconds(1)
    expect(asked).toHaveBeenCalledTimes(before + 1)
  })
})

it('is still warned in front of a microphone that gives nothing', async () => {
  await speaking()
  nothing()
  await seconds(16)
  expect(notices('audio.noAudioDetectedToast')).toBe(1)
})
