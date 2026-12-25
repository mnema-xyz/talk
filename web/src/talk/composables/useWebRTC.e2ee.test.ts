import { describe, it, expect, vi } from 'vitest'
import { present } from '../../media-test.fixture'
import { fixtureId, userFixture } from '../../test-fixtures.fixture'
import { useAuthStore } from '../../stores/auth'
import { t } from '../../i18n'
import { useVoiceStore } from '../../stores/voice'
import { useToastStore } from '../../stores/toast'
import { installHarness, FakePC, audioElements, fakeTrack, grantMic, installRecordingCall, micRequests, negotiate, remoteStreamFor, setup } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

describe('protected media', () => {
  it('tells the call what each incoming line carries, from the stream the SFU names', async () => {
    const call = installRecordingCall()
    const { rtc } = setup()
    useAuthStore().user = userFixture()
    const join = rtc.joinVoiceChannel('ch-1')
    await grantMic()
    await join
    const pc = await negotiate()
    const ontrack = present(pc.ontrack) as unknown as (event: unknown) => void
    const receiver = (name: string) => ({ name }) as unknown as RTCRtpReceiver
    ontrack({ track: fakeTrack('audio'), streams: [remoteStreamFor('alice')], receiver: receiver('mic') })
    ontrack({ track: fakeTrack('audio'), streams: [remoteStreamFor('screen:alice')], receiver: receiver('screenAudio') })
    ontrack({ track: fakeTrack('video'), streams: [remoteStreamFor('alice')], receiver: receiver('screen') })
    ontrack({ track: fakeTrack('video'), streams: [remoteStreamFor('cam:alice')], receiver: receiver('camera') })
    expect(call.protectIncoming.mock.calls.map(c => [(c[0] as unknown as { name: string }).name, c[1], c[2]])).toEqual([
      ['mic', 'alice', 0], ['screenAudio', 'alice', 3], ['screen', 'alice', 2], ['camera', 'alice', 1],
    ])
  })

  it('seals the call for the signed-in member, and asks for pictures under each new key', async () => {
    const call = installRecordingCall()
    const user = userFixture()
    const { rtc, sent } = setup()
    useAuthStore().user = user
    const join = rtc.joinVoiceChannel('ch-1')
    await grantMic()
    await join
    expect(call.start).toHaveBeenCalledWith('ch-1', user.id)
    const pc = await negotiate()
    present(pc.ontrack)({ track: fakeTrack(), streams: [remoteStreamFor('alice')] })
    expect(call.protectIncoming).toHaveBeenCalledWith(undefined, 'alice', 0)
    expect(audioElements.length).toBeGreaterThan(0)
    const keyframes = sent.filter(event => event.type === 'webrtc_request_keyframe').length
    call.tell.key()
    expect(sent.filter(event => event.type === 'webrtc_request_keyframe')).toHaveLength(keyframes + 1)
    rtc.leaveVoiceChannel()
    expect(call.stop).toHaveBeenCalledOnce()
    call.tell.key()
    expect(sent.filter(event => event.type === 'webrtc_request_keyframe')).toHaveLength(keyframes + 1)
    expect(useToastStore().toasts).toEqual([])
  })

  it('keeps the safety code of the current keys in the voice store', async () => {
    const call = installRecordingCall()
    const { rtc } = setup()
    const join = rtc.joinVoiceChannel('ch-1')
    await grantMic()
    await join
    const verification = { epoch: 3, code: '01234 56789 01234 56789', members: [fixtureId(1)] }
    call.tell.verification(verification)
    expect(useVoiceStore().mediaVerification).toEqual(verification)
    call.tell.verification(null)
    expect(useVoiceStore().mediaVerification).toBeNull()
  })

  it('arms every receiver before it answers the offer', async () => {
    const call = installRecordingCall()
    const { rtc } = setup()
    const join = rtc.joinVoiceChannel('ch-1')
    await grantMic()
    await join
    const order: string[] = []
    call.prepareIncoming.mockImplementation(() => { order.push('prepare'); return true })
    vi.spyOn(FakePC.prototype, 'setLocalDescription').mockImplementation(async () => { order.push('answer') })
    const pc = await negotiate()
    expect(call.prepareIncoming.mock.calls.map(([receiver]) => receiver)).toEqual(pc.transceivers.map(t => t.receiver))
    expect(order).toEqual(['prepare', 'prepare', 'prepare', 'prepare', 'answer'])
  })

  it('does not publish or play when the call cannot be protected', async () => {
    const call = installRecordingCall(false)
    const { rtc, voice } = setup()
    const join = rtc.joinVoiceChannel('ch-1')
    await grantMic()
    await join
    const pc = await negotiate()
    for (const sender of pc.senders) expect(sender.replaceTrack).not.toHaveBeenCalled()
    present(pc.ontrack)({ track: fakeTrack(), streams: [remoteStreamFor('alice')] })
    present(pc.ontrack)({ track: fakeTrack('video'), streams: [remoteStreamFor('bob')] })
    expect(audioElements).toEqual([])
    expect(voice.remoteScreenStream).toBeNull()
    expect(voice.userVideoStreams).toEqual({})
    expect(call.protectSender).toHaveBeenCalled()
    expect(call.protectIncoming).toHaveBeenCalled()
    expect(voice.localAudioStream).toBeNull()
    expect(voice.localCameraStream).toBeNull()
    expect(voice.localScreenStream).toBeNull()
    const captures = vi.mocked(navigator.mediaDevices.getUserMedia).mock.calls.length
    await rtc.startCamera()
    await rtc.startScreenShare()
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(captures)
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual([t('voice.mediaUnprotected')])
  })

  it('stops a camera prompt that resolves after the call is unprotected', async () => {
    installRecordingCall(false)
    const { rtc, voice } = setup()
    const join = rtc.joinVoiceChannel('ch-1')
    await vi.waitFor(() => expect(micRequests.length).toBe(1))
    const pendingCamera = rtc.startCamera()
    await vi.waitFor(() => expect(micRequests.length).toBe(2))
    present(micRequests.shift())()
    await join
    await negotiate()
    const camera = present(micRequests.shift())
    const track = present(camera.stream.getTracks()[0])
    camera()
    await pendingCamera
    expect(voice.isCameraOn).toBe(false)
    expect(voice.localCameraStream).toBeNull()
    expect(track.stop).toHaveBeenCalled()
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual([t('voice.mediaUnprotected')])
  })
})
