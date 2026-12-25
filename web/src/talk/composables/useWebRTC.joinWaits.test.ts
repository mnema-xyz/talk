import { describe, it, expect, vi } from 'vitest'
import { toRaw } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { present } from '../../media-test.fixture'
import { t } from '../../i18n'
import { installMediaCall } from '../../lib/media/api'
import { useAuthStore } from '../../stores/auth'
import { useToastStore } from '../../stores/toast'
import { pendingConfirm } from '../../shared/lib/confirm'
import { channelFixture, userFixture, voiceUserFixture } from '../../test-fixtures.fixture'
import * as voiceSession from '../lib/voiceSession'
import { fakeTrack, grantMic, installHarness, negotiate, permissiveMediaCall, remoteStreamFor, setup } from './useWebRTC.harness.fixture'
import { SEAL_WAIT_MS } from './webrtc/sealing'
import { MIC_WAIT_MS } from './webrtc/session'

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
    voiceSession.save('behind', { user: null, muted: false, deafened: false })
    const resume = rtc.resumeVoiceSession()
    await grantMic()
    expect(await resume).toBe(true)
    expect(sent.filter(e => e.type === 'voice_join')).toHaveLength(1)
  })
})

/** A microphone the browser does not hand over yet: an unanswered question, a device that hangs. */
async function joinedWithoutMicrophone() {
  vi.useFakeTimers()
  const call = setup()
  const join = call.rtc.joinVoiceChannel('patient')
  await vi.advanceTimersByTimeAsync(MIC_WAIT_MS)
  await join
  return call
}

const waitingNotices = () => useToastStore().toasts.filter(toast => toast.text === t('voice.micPending'))

describe('a join while the browser holds the microphone back', () => {
  it('goes into the Talk without it and says that it waits', async () => {
    const { voice, sent } = await joinedWithoutMicrophone()
    expect(sent.filter(e => e.type === 'voice_join')).toEqual([{ type: 'voice_join', payload: { channel_id: 'patient', tab: expect.any(String), busy_reason: true } }])
    expect(voice.localAudioStream).toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(waitingNotices()).toHaveLength(1)
  })

  it('puts the microphone onto the running call when it comes', async () => {
    const { voice, rtc } = await joinedWithoutMicrophone()
    vi.useRealTimers()
    const pc = await negotiate()
    await grantMic()
    await flushPromises()
    const sent = present(present(toRaw(voice.localAudioStream)).getAudioTracks()[0])
    expect(present(pc.senders[0]).replaceTrack).toHaveBeenLastCalledWith(sent)
    expect(waitingNotices()).toHaveLength(0)
    rtc.leaveVoiceChannel()
    expect(sent.stop).toHaveBeenCalled()
  })

  // After a reload nobody has clicked yet: the browser plays nothing until the microphone is open, and some not even then.
  it.each([
    { name: 'turns the sound on with it', stillWantsClick: false },
    { name: 'keeps asking for a click where the browser still wants one', stillWantsClick: true },
  ])('$name', async ({ stillWantsClick }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { voice } = await joinedWithoutMicrophone()
    vi.useRealTimers()
    const pc = await negotiate()
    let microphoneOpen = false
    const PlainAudio = globalThis.Audio
    const play = vi.fn(async () => { if (!microphoneOpen || stillWantsClick) throw new DOMException('gesture', 'NotAllowedError') })
    vi.stubGlobal('Audio', function () { return Object.assign(new PlainAudio(), { play }) })
    present(pc.ontrack)({ track: fakeTrack(), streams: [remoteStreamFor('alice')] })
    await flushPromises()
    expect(voice.audioBlocked).toBe(true)
    microphoneOpen = true
    await grantMic()
    await flushPromises()
    expect(play).toHaveBeenCalledTimes(2)
    expect(voice.audioBlocked).toBe(stillWantsClick)
  })

  it('keeps a microphone that comes late closed for a muted member', async () => {
    const { voice } = await joinedWithoutMicrophone()
    voice.toggleMute()
    await grantMic()
    await vi.advanceTimersByTimeAsync(100)
    expect(present(present(toRaw(voice.localAudioStream)).getAudioTracks()[0]).enabled).toBe(false)
  })

  it('lets go of a microphone that comes after the member left, and of the notice', async () => {
    const { voice, rtc } = await joinedWithoutMicrophone()
    rtc.leaveVoiceChannel()
    expect(waitingNotices()).toHaveLength(0)
    const capture = await grantMic()
    await vi.advanceTimersByTimeAsync(0)
    expect(present(capture.getTracks()[0]).stop).toHaveBeenCalled()
    expect(voice.localAudioStream).toBeNull()
  })

  it('keeps waiting for it when a lobby refuses the member meanwhile', async () => {
    const { rtc, chat, voice } = await joinedWithoutMicrophone()
    chat.uncategorized = [channelFixture({ id: 'lobby', is_lobby: true, type: 'voice' })]
    void rtc.joinVoiceChannel('lobby')
    await vi.advanceTimersByTimeAsync(0)
    chat.handleWSEvent({ type: 'voice_kicked', payload: { channel_id: 'lobby', reason: 'talk_rate_limited' } })
    await grantMic()
    await vi.advanceTimersByTimeAsync(0)
    expect(voice.currentChannelId).toBe('patient')
    expect(voice.localAudioStream).not.toBeNull()
  })

  it('keeps waiting for it when the member declines to take another call over', async () => {
    const { rtc, voice } = await joinedWithoutMicrophone()
    const me = userFixture()
    voice.channelUsers = { other: { [me.id]: voiceUserFixture({ id: me.id }) } }
    useAuthStore().user = me
    const other = rtc.joinVoiceChannel('third')
    await vi.advanceTimersByTimeAsync(0)
    present(pendingConfirm.value).resolve(false)
    await other
    await grantMic()
    await vi.advanceTimersByTimeAsync(0)
    expect(voice.currentChannelId).toBe('patient')
    expect(voice.localAudioStream).not.toBeNull()
  })

  it('says why when the microphone is refused in the end', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let refuse: (reason: DOMException) => void = () => {}
    vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValue(new Promise((_, reject) => { refuse = reject }))
    const { voice } = await joinedWithoutMicrophone()
    refuse(new DOMException('no', 'NotAllowedError'))
    await vi.advanceTimersByTimeAsync(0)
    expect(waitingNotices()).toHaveLength(0)
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual([t('voice.micDenied')])
    expect(voice.currentChannelId).toBe('patient')
  })

  it('attaches a microphone that comes while the join still waits for the socket', async () => {
    vi.useFakeTimers()
    const { rtc, chat, voice, sent } = setup()
    chat.isConnected = false
    const join = rtc.joinVoiceChannel('patient')
    await vi.advanceTimersByTimeAsync(MIC_WAIT_MS)
    await grantMic()
    await vi.advanceTimersByTimeAsync(0)
    chat.isConnected = true
    await join
    expect(sent.filter(e => e.type === 'voice_join')).toHaveLength(1)
    expect(voice.localAudioStream).not.toBeNull()
  })
})

describe('a join while nobody says whether this browser can seal call media', () => {
  it('is refused with a reason instead of waiting for ever', async () => {
    vi.useFakeTimers()
    installMediaCall({ ...permissiveMediaCall, canSeal: () => new Promise<boolean>(() => {}) })
    const { rtc, voice, sent } = setup()
    const join = rtc.joinVoiceChannel('sealed')
    await vi.advanceTimersByTimeAsync(SEAL_WAIT_MS)
    await join
    expect(sent.some(e => e.type === 'voice_join')).toBe(false)
    expect(voice.currentChannelId).toBeNull()
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual([t('voice.mediaLoadFailed')])
  })
})

describe('coming back after a reload while the channel list is missing', () => {
  const saved = () => {
    voiceSession.save('talk', { user: null, muted: false, deafened: false })
    return setup()
  }

  it('asks for the list once more before it takes the Talk for gone', async () => {
    const { rtc, chat, sent } = saved()
    const known = vi.spyOn(chat, 'isVoiceChannel').mockReturnValue(false)
    chat.fetchChannels = vi.fn(async () => { known.mockReturnValue(true) })
    const resume = rtc.resumeVoiceSession()
    await grantMic()
    expect(await resume).toBe(true)
    expect(sent.filter(e => e.type === 'voice_join')).toHaveLength(1)
  })

  it('leaves the member where it went meanwhile', async () => {
    const { rtc, chat, voice, sent } = saved()
    const known = vi.spyOn(chat, 'isVoiceChannel').mockReturnValue(false)
    chat.fetchChannels = vi.fn(async () => { known.mockReturnValue(true); voice.setChannel('elsewhere') })
    expect(await rtc.resumeVoiceSession()).toBe(false)
    expect(voice.currentChannelId).toBe('elsewhere')
    expect(sent.some(e => e.type === 'voice_join')).toBe(false)
  })

  it('forgets a Talk that is gone, also when nobody answers', async () => {
    vi.useFakeTimers()
    const { rtc, chat } = saved()
    vi.spyOn(chat, 'isVoiceChannel').mockReturnValue(false)
    chat.fetchChannels = vi.fn(() => new Promise<void>(() => {}))
    const resume = rtc.resumeVoiceSession()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await resume).toBe(false)
    expect(voiceSession.recent()).toBeNull()
  })
})
