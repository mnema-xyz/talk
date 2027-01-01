import { describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { t } from '../../i18n'
import { clock } from '../../lib/media/clock'
import { pingAnswered, useSocketStore } from '../../stores/socket'
import { useToastStore } from '../../stores/toast'
import { channelFixture } from '../../test-fixtures.fixture'
import { comesBack, fakeStream, grantMic, installHarness, joined, joinOf, setup } from './useWebRTC.harness.fixture'
import { MIC_WAIT_MS } from './webrtc/joinMicrophone'
import { AS_IT_WAS_MS, TAKE_UP_MS } from './webrtc/returnCall'
import type { useVoiceStore } from '../../stores/voice'
import type { useWebRTC } from './useWebRTC'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

type Sent = { type: string, payload?: unknown }
type Voice = ReturnType<typeof useVoiceStore>
type Rtc = ReturnType<typeof useWebRTC>

const of = (sent: Sent[], type: string) => sent.filter(event => event.type === type)
const texts = () => useToastStore().toasts.map(toast => toast.text)
const joinNotice = () => useToastStore().toasts.find(toast => toast.action?.label === t('voice.join'))

function heardAgo(ms: number) {
  useSocketStore().transport().lastHeard = { mono: clock.now() - ms, wall: clock.wall() - ms }
}

function devicesOn(rtc: Rtc, voice: Voice) {
  rtc.localCameraStream.value = fakeStream(['video'])
  rtc.localScreenStream.value = fakeStream(['video'])
  voice.isCameraOn = true
  voice.isScreenSharing = true
}

/** Moves both clocks together, so a wait that already began looks that much older. */
function movingClocks() {
  let mono = 5_000_000
  let wall = 1_700_000_000_000
  vi.spyOn(clock, 'now').mockImplementation(() => mono)
  vi.spyOn(clock, 'wall').mockImplementation(() => wall)
  return { by(ms: number) { mono += ms; wall += ms } }
}

async function pressJoin() {
  const notice = joinNotice()
  if (!notice?.action) throw new Error('no Join notice')
  await notice.action.onClick()
  await flushPromises()
}

describe('a call that comes back by itself', () => {
  it('comes back as it was for up to two minutes, camera and screen share included', async () => {
    const { rtc, voice, sent } = await joined()
    devicesOn(rtc, voice)
    heardAgo(AS_IT_WAS_MS - 1000)
    await comesBack(rtc)
    expect(voice.isMuted).toBe(false)
    expect(voice.isCameraOn).toBe(true)
    expect(voice.isScreenSharing).toBe(true)
    expect(of(sent, 'voice_join').at(-1)).toEqual(joinOf('ch-1', { resume: true }))
    expect(texts()).not.toContain(t('voice.backMuted'))
  })

  it('mutes and ends the camera and the screen share after two minutes, and says so', async () => {
    const { rtc, voice, sent } = await joined()
    devicesOn(rtc, voice)
    heardAgo(AS_IT_WAS_MS + 1000)
    await comesBack(rtc)
    expect(voice.isMuted).toBe(true)
    expect(voice.isCameraOn).toBe(false)
    expect(voice.isScreenSharing).toBe(false)
    expect(rtc.localCameraStream.value).toBeNull()
    expect(rtc.localScreenStream.value).toBeNull()
    expect(of(sent, 'webrtc_camera_stop')).toHaveLength(1)
    expect(of(sent, 'webrtc_screenshare_stop')).toHaveLength(1)
    expect(of(sent, 'voice_join').at(-1)).toEqual(joinOf('ch-1', { resume: true }))
    expect(texts().join(' ')).toContain(t('voice.backMuted'))
    expect(texts().join(' ')).toContain(t('voice.backCameraOff'))
    expect(texts().join(' ')).toContain(t('voice.backScreenEnded'))
    expect(useToastStore().toasts.some(toast => toast.detail === t('voice.backAfterMinutes'))).toBe(true)
  })

  it('leaves someone who was already muted or deafened that way', async () => {
    const { rtc, voice } = await joined()
    voice.isMuted = true
    voice.isDeafened = true
    heardAgo(5 * 60_000)
    await comesBack(rtc)
    expect(voice.isMuted).toBe(true)
    expect(voice.isDeafened).toBe(true)
  })

  it('mutes push to talk without turning it into an open microphone', async () => {
    const { rtc, voice } = await joined()
    voice.inputMode = 'ptt'
    heardAgo(5 * 60_000)
    await comesBack(rtc)
    expect(voice.inputMode).toBe('ptt')
    expect(voice.isMuted).toBe(true)
  })

  it('ends the call after ten minutes, with a notice and Join, and no media failure', async () => {
    const { rtc, voice, sent } = await joined()
    devicesOn(rtc, voice)
    const before = sent.length
    heardAgo(TAKE_UP_MS + 1000)
    await comesBack(rtc)
    expect(voice.currentChannelId).toBeNull()
    expect(voice.isCameraOn).toBe(false)
    expect(sent.slice(before).some(event => event.type === 'voice_join')).toBe(false)
    expect(sent.slice(before)).toContainEqual({ type: 'voice_leave', payload: { channel_id: 'ch-1', tab: expect.any(String) } })
    expect(texts()).toContain(t('voice.goneLong'))
    expect(texts()).not.toContain(t('voice.mediaUnavailable'))
    expect(joinNotice()?.stays).toBe(true)
  })

  it('counts two gaps with no answer between them as one', async () => {
    const { rtc, voice } = await joined()
    // 1:50 and then 0:20, and nothing from the server in between.
    heardAgo(110_000 + 20_000)
    await comesBack(rtc)
    expect(voice.isMuted).toBe(true)
    expect(voice.currentChannelId).toBe('ch-1')
  })

  it('starts again from an answer that arrived between two gaps', async () => {
    const { rtc, voice } = await joined()
    const socket = useSocketStore().transport()
    const at = clock.now() - 20_000
    socket.pings.push({ t: 42, at, wall: clock.wall() - 20_000 })
    heardAgo(5 * 60_000)
    expect(pingAnswered(socket, 42)).toBe(at)
    await comesBack(rtc)
    expect(voice.isMuted).toBe(false)
  })

  it('ends the call when the clock was set back, as far as the page can tell', async () => {
    const { rtc, voice, sent } = await joined()
    const before = sent.length
    useSocketStore().transport().lastHeard = { mono: clock.now() - 60_000, wall: clock.wall() + 5 * 60_000 }
    await comesBack(rtc)
    expect(voice.currentChannelId).toBeNull()
    expect(sent.slice(before).some(event => event.type === 'voice_join')).toBe(false)
    expect(texts()).toContain(t('voice.goneLong'))
  })

  it('counts a sleep, which only the wall clock sees', async () => {
    const { rtc, voice } = await joined()
    useSocketStore().transport().lastHeard = { mono: clock.now(), wall: clock.wall() - 3 * 60_000 }
    await comesBack(rtc)
    expect(voice.isMuted).toBe(true)
    expect(voice.currentChannelId).toBe('ch-1')
  })

  it('mutes a microphone that is still on its way after a few minutes', async () => {
    vi.useFakeTimers()
    const { rtc, voice, sent } = setup()
    const join = rtc.joinVoiceChannel('ch-1')
    await vi.advanceTimersByTimeAsync(MIC_WAIT_MS)
    await join
    expect(voice.localAudioStream).toBeNull()
    expect(voice.isMuted).toBe(false)
    heardAgo(5 * 60_000)
    rtc.rejoinAfterReconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(voice.isMuted).toBe(true)
    expect(of(sent, 'voice_join').some(event => (event.payload as { resume?: boolean }).resume)).toBe(true)
  })
})

describe('a microphone that is still on its way', () => {
  it('is muted after a few minutes, also when the one of the call before came meanwhile', async () => {
    vi.useFakeTimers()
    const { rtc, voice } = setup()
    for (const talk of ['ch-1', 'ch-2']) {
      const join = rtc.joinVoiceChannel(talk)
      await vi.advanceTimersByTimeAsync(MIC_WAIT_MS)
      await join
    }
    await grantMic()
    await vi.advanceTimersByTimeAsync(0)
    expect(voice.localAudioStream).toBeNull()
    heardAgo(5 * 60_000)
    rtc.rejoinAfterReconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(voice.isMuted).toBe(true)
  })
})

describe('a join that waited for the socket', () => {
  async function waited(ms: number) {
    const move = movingClocks()
    const ctx = setup()
    ctx.chat.isConnected = false
    const joining = ctx.rtc.joinVoiceChannel('ch-1')
    await grantMic()
    await flushPromises()
    move.by(ms)
    ctx.chat.isConnected = true
    await joining
    return ctx
  }

  it('joins as asked within two minutes', async () => {
    const { voice, sent } = await waited(30_000)
    expect(of(sent, 'voice_join')).toEqual([joinOf('ch-1')])
    expect(voice.isMuted).toBe(false)
    expect(voice.currentChannelId).toBe('ch-1')
  })

  it('joins muted after a few minutes, and not as a media failure', async () => {
    const { voice, sent } = await waited(5 * 60_000)
    expect(of(sent, 'voice_join')).toEqual([joinOf('ch-1')])
    expect(voice.isMuted).toBe(true)
    expect(texts()).toContain(t('voice.backMuted'))
    expect(texts()).not.toContain(t('voice.mediaUnavailable'))
  })

  it('does not join after ten minutes, and Join asks again', async () => {
    const { voice, sent } = await waited(TAKE_UP_MS + 1000)
    expect(of(sent, 'voice_join')).toEqual([])
    expect(voice.currentChannelId).toBeNull()
    expect(texts()).toContain(t('voice.goneLong'))
    expect(texts()).not.toContain(t('voice.mediaUnavailable'))
    await pressJoin()
    await grantMic()
    await flushPromises()
    expect(of(sent, 'voice_join')).toEqual([joinOf('ch-1')])
    expect(voice.isCameraOn).toBe(false)
    expect(voice.isScreenSharing).toBe(false)
  })
})

describe('a lobby that waited for the socket', () => {
  function lobby() {
    const move = movingClocks()
    const ctx = setup()
    ctx.chat.uncategorized = [channelFixture({ id: 'lobby', is_lobby: true, type: 'voice' })]
    ctx.chat.isConnected = false
    return { ...ctx, move }
  }

  it('opens the Talk once the socket is back within two minutes', async () => {
    const { rtc, chat, sent, move } = lobby()
    const joining = rtc.joinVoiceChannel('lobby')
    await flushPromises()
    move.by(30_000)
    chat.isConnected = true
    await flushPromises()
    expect(of(sent, 'voice_join')).toEqual([{ type: 'voice_join', payload: { channel_id: 'lobby', media: 2, tab: expect.any(String) } }])
    void joining
  })

  it('does not open a Talk after ten minutes, and Join asks again', async () => {
    const { rtc, chat, sent, move } = lobby()
    void rtc.joinVoiceChannel('lobby')
    await flushPromises()
    move.by(TAKE_UP_MS + 1000)
    chat.isConnected = true
    await flushPromises()
    expect(of(sent, 'voice_join')).toEqual([])
    expect(texts()).toContain(t('voice.goneLong'))
    await pressJoin()
    await flushPromises()
    expect(of(sent, 'voice_join')).toEqual([{ type: 'voice_join', payload: { channel_id: 'lobby', media: 2, tab: expect.any(String) } }])
  })
})
