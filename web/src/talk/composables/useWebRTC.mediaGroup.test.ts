import { afterEach, describe, it, expect, vi } from 'vitest'
import { present } from '../../media-test.fixture'
import { t } from '../../i18n'
import { useChatStore } from '../../stores/chat'
import { useToastStore } from '../../stores/toast'
import { installHarness, FakePC, cameraCapture, comesBack, fakeStream, grantMic, installRecordingCall, joined, joinedWithCameraLayers, joinOf, negotiate, setup, SFU_OFFER, type ClientSentEvent } from './useWebRTC.harness.fixture'
import { RECOVER_MS } from './webrtc/joinMessage'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

const TALK = 'ch-1'
const types = (sent: ClientSentEvent[]) => sent.map(event => event.type)
const toasts = () => useToastStore().toasts.map(toast => toast.text)

/** In the Talk with a media connection that stands. */
async function connected() {
  const call = installRecordingCall()
  const handlers = vi.spyOn(useChatStore(), 'setWebRTCHandlers')
  const world = await joined()
  world.pc.connectionState = 'connected'
  const dropped = (code?: number) => { present(handlers.mock.lastCall)[0].onDropped(code) }
  /** The socket closes and is back at once. */
  const drop = async (code?: number) => {
    dropped(code)
    world.sent.length = 0
    await comesBack(world.rtc)
  }
  const answered = (sentAt: number) => { present(handlers.mock.lastCall)[0].onAnswered(sentAt) }
  return { call, drop, dropped, answered, ...world }
}

describe('the messages of the media group', () => {
  it('go to the call when they are about its Talk', async () => {
    const { call, chat } = await connected()
    const body = { number: 1, lead: null }
    chat.handleWSEvent({ type: 'media_lead', payload: { channel_id: TALK, n: 7, body } })
    chat.handleWSEvent({ type: 'media_lead', payload: { channel_id: 'other', n: 8, body } })
    expect(call.receive.mock.calls).toEqual([['media_lead', 7, body]])
  })

  it('come with the time of the newest ping the server answered', async () => {
    const { call, answered } = await connected()
    answered(4711)
    expect(call.answered).toHaveBeenCalledWith(4711)
  })

  it('go out for the Talk I am in, and for no other', async () => {
    const { call, sent } = await connected()
    sent.length = 0
    const message = { type: 'media_offer', body: { package: 'cGFja2FnZQ==' } } as const
    call.tell.send(TALK, message)
    call.tell.send('other', message)
    expect(sent).toEqual([{ type: 'media_offer', payload: { channel_id: TALK, body: message.body } }])
  })

  it('ends the connection when one of them is missing', async () => {
    const { call, chat } = await connected()
    const renew = vi.spyOn(chat, 'renewConnection').mockImplementation(() => {})
    call.tell.reconnect()
    expect(renew).toHaveBeenCalledOnce()
  })
})

describe('a member who gets no place in the media group', () => {
  it('leaves and is asked to load the page again when the server never tells the room', async () => {
    const { call, voice, sent } = await connected()
    call.tell.unanswered()
    expect(voice.currentChannelId).toBeNull()
    expect(sent.at(-1)).toMatchObject({ type: 'voice_leave' })
    expect(toasts()).toEqual([t('voice.mediaUnavailable')])
  })

  it('does not go in at all when it can make no keys, and lets go of the microphone', async () => {
    const call = installRecordingCall()
    call.enter.mockResolvedValue(null)
    const { rtc, voice, sent } = setup()
    const join = rtc.joinVoiceChannel(TALK)
    const capture = await grantMic()
    await join
    expect(types(sent)).not.toContain('voice_join')
    expect(voice.currentChannelId).toBeNull()
    expect(present(capture.getTracks()[0]).stop).toHaveBeenCalled()
    expect(toasts()).toEqual([t('voice.mediaUnavailable')])
  })

  it('is told that nobody hears it, until somebody does', async () => {
    const { call } = await connected()
    call.tell.paused('apart')
    expect(toasts()).toEqual([t('voice.pausedApart')])
    call.tell.paused(null)
    expect(toasts()).toEqual([])
  })
})

describe('a join whose connection drops while its keys are made', () => {
  it('is not sent for the connection before when the next one is there already', async () => {
    const call = installRecordingCall()
    const { rtc, chat, sent } = setup()
    call.enter.mockImplementationOnce(async () => {
      chat.reconnectCount++
      return { state: null, package: 'b2xk' }
    })
    const join = rtc.joinVoiceChannel(TALK)
    await grantMic()
    await join
    expect(sent.filter(event => event.type === 'voice_join')).toEqual([joinOf(TALK)])
  })

  it('leaves it to the next reconnect when it was a resume', async () => {
    const { call, chat, sent, voice, rtc } = await connected()
    sent.length = 0
    call.enter.mockImplementationOnce(async () => {
      chat.isConnected = false
      return null
    })
    await comesBack(rtc)
    expect(sent).toEqual([])
    expect(voice.currentChannelId).toBe(TALK)
    chat.isConnected = true
    chat.reconnectCount++
    await comesBack(rtc)
    expect(sent.filter(event => event.type === 'voice_join')).toHaveLength(1)
  })

  it('asks again on the new connection and sends one voice_join', async () => {
    const call = installRecordingCall()
    const { rtc, chat, sent } = setup()
    call.enter.mockImplementationOnce(async () => {
      chat.isConnected = false
      chat.reconnectCount++
      setTimeout(() => { chat.isConnected = true })
      return { state: null, package: 'b2xk' }
    })
    const join = rtc.joinVoiceChannel(TALK)
    await grantMic()
    await join
    expect(sent.filter(event => event.type === 'voice_join')).toEqual([joinOf(TALK)])
    expect(call.enter).toHaveBeenCalledTimes(2)
  })
})

describe('the media connection when only the socket dropped', () => {
  it('goes on, and the server is asked to go on with it as well', async () => {
    const { call, drop, sent, pc } = await connected()
    await drop()
    expect(call.lost).toHaveBeenCalledOnce()
    expect(call.start).toHaveBeenCalledOnce()
    expect(sent[0]).toEqual(joinOf(TALK, { resume: true, keep_media: true }))
    expect(pc.closed).toBe(false)
    expect(FakePC.instances).toHaveLength(1)
  })

  it('tells the server what was switched off meanwhile once it goes on', async () => {
    const { drop, sent, chat, pc, voice } = await connected()
    voice.setUserVideoStream('ben', fakeStream(['video']))
    await drop()
    sent.length = 0
    chat.handleWSEvent({ type: 'webrtc_kept', payload: { channel_id: TALK } })
    expect(types(sent)).toEqual(['webrtc_screenshare_stop', 'webrtc_camera_stop'])
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: SFU_OFFER } })
    await vi.waitFor(() => expect(types(sent)).toContain('webrtc_answer'))
    expect(pc.closed).toBe(false)
    expect(voice.userVideoStreams).toHaveProperty('ben')
  })

  it('tells the server that my camera and my screen are on once it goes on', async () => {
    const { drop, sent, chat, rtc } = await connected()
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce(fakeStream(['video']))
    await rtc.startCamera()
    navigator.mediaDevices.getDisplayMedia = vi.fn(async () => fakeStream(['video']))
    await rtc.startScreenShare()
    await drop()
    sent.length = 0
    chat.handleWSEvent({ type: 'webrtc_kept', payload: { channel_id: TALK } })
    expect(sent.slice(0, 2)).toEqual([{ type: 'webrtc_screenshare_start', payload: {} }, { type: 'webrtc_request_keyframe', payload: { source: 'camera' } }])
  })

  it.each(['webrtc_offer', 'webrtc_candidate'] as const)('is replaced when the server has a new one (%s), and what it told of the others stays', async (first) => {
    const { drop, chat, pc, voice } = await connected()
    await drop()
    chat.handleWSEvent({ type: 'webrtc_media_state', payload: { channel_id: TALK, user_id: 'ben', screen: true, camera: false } })
    if (first === 'webrtc_offer') chat.handleWSEvent({ type: first, payload: { type: 'offer', sdp: SFU_OFFER } })
    else chat.handleWSEvent({ type: first, payload: { candidate: 'x' } })
    expect(pc.closed).toBe(true)
    expect(FakePC.instances).toHaveLength(2)
    expect(voice.mediaState).toHaveProperty('ben')
    const fresh = await negotiate()
    expect(fresh.closed).toBe(false)
    expect(FakePC.instances).toHaveLength(2)
  })

  it('forgets who has a screen or a camera on until the server says it again', async () => {
    const { drop, chat, voice } = await connected()
    chat.handleWSEvent({ type: 'webrtc_media_state', payload: { channel_id: TALK, user_id: 'ben', screen: true, camera: false } })
    await drop()
    expect(voice.mediaState).toEqual({})
  })

  it.each([
    ['has failed', (pc: FakePC) => { pc.connectionState = 'failed' }, undefined],
    ['has to be renewed', () => {}, 4002],
    ['belongs to a tab the server closed', () => {}, 4001],
  ])('is not kept when it %s', async (_why, change, code) => {
    const { drop, sent, pc } = await connected()
    change(pc)
    await drop(code)
    expect(sent[0]).toEqual(joinOf(TALK, { resume: true }))
    expect(pc.closed).toBe(true)
  })

  it('declares the layers of a running camera again once it goes on', async () => {
    const handlers = vi.spyOn(useChatStore(), 'setWebRTCHandlers')
    const { rtc, chat, sent, pc } = await joinedWithCameraLayers()
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce(cameraCapture(1280, 720).stream)
    await rtc.startCamera()
    pc.connectionState = 'connected'
    present(handlers.mock.lastCall)[0].onDropped()
    await comesBack(rtc)
    sent.length = 0
    chat.handleWSEvent({ type: 'webrtc_kept', payload: { channel_id: TALK } })
    // Before the word that it is on: that is when the server decides whether it takes layers.
    expect(types(sent)).toEqual(['webrtc_screenshare_stop', 'webrtc_layers', 'webrtc_request_keyframe'])
  })

  describe('that fell silent with the network', () => {
    /** The network took both; the server says that the media connection goes on. */
    async function back() {
      const world = await connected()
      const renew = vi.spyOn(world.chat, 'renewConnection').mockImplementation(() => {})
      world.pc.connectionState = 'disconnected'
      await world.drop()
      expect(world.sent[0]).toEqual(joinOf(TALK, { resume: true, keep_media: true }))
      vi.useFakeTimers()
      world.chat.handleWSEvent({ type: 'webrtc_kept', payload: { channel_id: TALK } })
      return { ...world, renew }
    }
    afterEach(() => { vi.useRealTimers() })

    it('goes on by itself', async () => {
      const { pc, renew } = await back()
      pc.connectionState = 'connected'
      vi.advanceTimersByTime(60_000)
      expect(renew).not.toHaveBeenCalled()
    })

    it('is given up for a new one when it stays silent', async () => {
      const { sent, rtc, renew } = await back()
      vi.advanceTimersByTime(RECOVER_MS - 1)
      expect(renew).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(renew).toHaveBeenCalledOnce()
      sent.length = 0
      await comesBack(rtc)
      expect(sent[0]).toEqual(joinOf(TALK, { resume: true }))
    })
  })

  it('is kept again after the one that had to be renewed was', async () => {
    const { drop, sent } = await connected()
    await drop(4002)
    present(FakePC.instances.at(-1)).connectionState = 'connected'
    await drop()
    expect(sent[0]).toEqual(joinOf(TALK, { resume: true, keep_media: true }))
  })

  it('is not kept after failed tries to come back from a drop that ended it', async () => {
    const { drop, dropped, sent } = await connected()
    dropped(4002)
    await drop(1006)
    expect(sent[0]).toEqual(joinOf(TALK, { resume: true }))
  })

  it('is not kept twice without an answer: the server may have a new one by now', async () => {
    const { drop, sent } = await connected()
    await drop()
    await drop()
    expect(sent[0]).toEqual(joinOf(TALK, { resume: true }))
  })
})
