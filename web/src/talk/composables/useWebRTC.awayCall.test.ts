import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '../../i18n'
import { momentNow } from '../../shared/lib/moment'
import { useAuthStore } from '../../stores/auth'
import { useSocketStore } from '../../stores/socket'
import { useToastStore } from '../../stores/toast'
import { channelFixture, userFixture, voiceUserFixture } from '../../test-fixtures.fixture'
import { grantMic, installHarness, joined } from './useWebRTC.harness.fixture'
import { ANSWER_MS } from './webrtc/awayCall'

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

const me = userFixture({ id: 'me' })
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms)

/** I am in the Talk ch-1; the server is there, and answers when `answers` says so. */
async function inTheTalk() {
  useAuthStore().user = me
  const call = await joined()
  const { chat, voice, sent } = call
  chat.uncategorized = [channelFixture({ id: 'ch-1', type: 'voice' })]
  voice.channelUsers = { 'ch-1': { me: voiceUserFixture({ id: 'me' }) } }
  const socket = useSocketStore().transport()
  socket.isConnected.value = true
  socket.lastHeard = momentNow()
  vi.useFakeTimers()
  const answers = () => { socket.lastHeard = momentNow() }
  const kicked = (reason?: string) => {
    chat.handleWSEvent({ type: 'voice_kicked', payload: { channel_id: 'ch-1', ...(reason ? { reason } : {}) } })
    chat.handleWSEvent({ type: 'voice_state_update', payload: { action: 'leave', channel_id: 'ch-1', user_id: 'me' } })
  }
  const before = sent.length
  const joins = () => sent.slice(before).filter(event => event.type === 'voice_join').map(event => event.payload)
  /** The page is in front again, and the server answers what it was asked then. */
  const front = async () => {
    show('visible')
    await later(500)
    answers()
    await later(500)
  }
  /** Long enough for a join that waits for the microphone to go out without it. */
  const staysOut = async () => {
    await later(10_000)
    expect(joins()).toEqual([])
    expect(voice.currentChannelId).toBeNull()
  }
  return { ...call, answers, kicked, joins, front, staysOut }
}
const lostNotices = () => useToastStore().toasts.filter(toast => toast.text === t('voice.connectionLost')).length

describe('a Talk that is lost while the page is not in front', () => {
  it('is taken up again when the page is in front, without a word', async () => {
    const { kicked, joins, front, voice } = await inTheTalk()
    show('hidden')
    kicked('connection_lost')
    await later(60_000)
    expect(joins()).toEqual([])
    expect(voice.currentChannelId).toBeNull()
    await front()
    await grantMic()
    await later(10)
    expect(joins()).toEqual([expect.objectContaining({ channel_id: 'ch-1' })])
    expect(joins()[0]).not.toHaveProperty('takeover')
    expect(voice.currentChannelId).toBe('ch-1')
    expect(lostNotices()).toBe(0)
  })

  it('is taken up muted when the member was muted', async () => {
    const { kicked, front, voice, sent } = await inTheTalk()
    voice.toggleMute()
    show('hidden')
    kicked('connection_lost')
    await front()
    await grantMic()
    await later(10)
    expect(sent.filter(event => event.type === 'voice_mute_state').at(-1)?.payload).toEqual({ muted: true, deafened: false })
  })

  it('is taken up when a page the phone had stopped learns of the loss only in front', async () => {
    const { kicked, joins, answers } = await inTheTalk()
    show('hidden')
    await later(60_000)
    show('visible')
    await later(300)
    answers()
    kicked('connection_lost')
    await later(300)
    await grantMic()
    await later(10)
    expect(joins()).toHaveLength(1)
    expect(lostNotices()).toBe(0)
  })

  it('says once that the microphone is refused, however often it is taken up', async () => {
    const { kicked, front, voice } = await inTheTalk()
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValue(new DOMException('no', 'NotAllowedError'))
    for (let i = 0; i < 2; i++) {
      show('hidden')
      kicked('connection_lost')
      await front()
      await later(10)
      expect(voice.currentChannelId).toBe('ch-1')
    }
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual([t('voice.micDenied')])
  })

  it('is taken up also when the list still shows the old seat', async () => {
    const { chat, joins, front } = await inTheTalk()
    show('hidden')
    chat.handleWSEvent({ type: 'voice_kicked', payload: { channel_id: 'ch-1', reason: 'connection_lost' } })
    await front()
    await grantMic()
    await later(10)
    expect(joins()).toHaveLength(1)
  })

  it.each([undefined, 'missing_permission', 'joined_elsewhere', 'voice_taken_over'])('stays lost when the reason is %s', async (reason) => {
    const { kicked, front, staysOut } = await inTheTalk()
    show('hidden')
    kicked(reason)
    await front()
    await staysOut()
  })

  it('stays where the member went on, on another device, which the phone learns only now', async () => {
    const { kicked, joins, front, voice, chat, staysOut } = await inTheTalk()
    show('hidden')
    kicked('connection_lost')
    await later(60_000)
    show('visible')
    await later(300)
    expect(joins()).toEqual([])
    voice.channelUsers = { 'ch-2': { me: voiceUserFixture({ id: 'me' }) } }
    chat.uncategorized = [...chat.uncategorized, channelFixture({ id: 'ch-2', type: 'voice' })]
    await front()
    await staysOut()
    expect(lostNotices()).toBe(0)
  })

  it('is told, not taken up, when the server does not answer', async () => {
    const { kicked, staysOut } = await inTheTalk()
    show('hidden')
    await later(5000)
    kicked('connection_lost')
    show('visible')
    await later(ANSWER_MS + 1000)
    expect(lostNotices()).toBe(1)
    await staysOut()
  })

  it('is taken up also after hours', async () => {
    const { kicked, joins, front } = await inTheTalk()
    show('hidden')
    kicked('connection_lost')
    await later(3 * 3_600_000)
    await front()
    await grantMic()
    await later(10)
    expect(joins()).toHaveLength(1)
  })

  it('is told, not taken up, when the Talk is gone', async () => {
    const { kicked, front, chat, staysOut } = await inTheTalk()
    show('hidden')
    kicked('connection_lost')
    chat.uncategorized = []
    await front()
    expect(lostNotices()).toBe(1)
    await staysOut()
  })

  it('is left alone for another account', async () => {
    const { kicked, front, staysOut } = await inTheTalk()
    show('hidden')
    kicked('connection_lost')
    useAuthStore().user = userFixture({ id: 'someone-else' })
    await front()
    await staysOut()
  })

  it('gives way to a Talk the member picks first', async () => {
    const { kicked, joins, answers, rtc, chat } = await inTheTalk()
    chat.uncategorized = [...chat.uncategorized, channelFixture({ id: 'ch-2', type: 'voice' })]
    show('hidden')
    kicked('connection_lost')
    show('visible')
    const picked = rtc.joinVoiceChannel('ch-2')
    await later(300)
    answers()
    await later(300)
    await grantMic()
    await picked
    expect(joins().map(join => (join as { channel_id: string }).channel_id)).toEqual(['ch-2'])
  })

  it('waits for the next time when the page is gone again before the server answered', async () => {
    const { kicked, joins, answers, front } = await inTheTalk()
    show('hidden')
    kicked('connection_lost')
    await later(5000)
    show('visible')
    await later(200)
    show('hidden')
    answers()
    await later(5000)
    expect(joins()).toEqual([])
    await front()
    await grantMic()
    await later(10)
    expect(joins()).toHaveLength(1)
  })
})

describe('a media connection that failed while the page was not in front', () => {
  /** The network was taken from the page: nothing arrives any more. */
  const fail = (pc: Awaited<ReturnType<typeof inTheTalk>>['pc']) => {
    pc.iceConnectionState = 'failed'
    pc.connectionState = 'failed'
    pc.oniceconnectionstatechange?.()
  }
  const RESUME = { channel_id: 'ch-1', resume: true, tab: expect.any(String) }

  it('is made anew when the page is in front, before the server gives the seat up', async () => {
    const { pc, joins, front } = await inTheTalk()
    show('hidden')
    fail(pc)
    await later(20_000)
    expect(useToastStore().toasts).toEqual([])
    expect(joins()).toEqual([])
    await front()
    expect(joins()).toEqual([RESUME])
  })

  it('is made anew also when the phone notices the failure only in front', async () => {
    const { pc, joins, answers } = await inTheTalk()
    show('hidden')
    await later(20_000)
    show('visible')
    await later(300)
    answers()
    fail(pc)
    await later(300)
    expect(joins()).toEqual([RESUME])
    expect(useToastStore().toasts).toEqual([])
  })

  it('gives way to the news that the seat is gone: one join, no resume', async () => {
    const { pc, joins, kicked, answers } = await inTheTalk()
    show('hidden')
    fail(pc)
    await later(60_000)
    show('visible')
    await later(200)
    // What the server said while the phone slept is read now, and then its answer.
    kicked('connection_lost')
    answers()
    await later(300)
    await grantMic()
    await later(10)
    expect(joins()).toEqual([expect.not.objectContaining({ resume: true })])
    expect(lostNotices()).toBe(0)
  })

  it('leaves the resume to a socket that had to be opened anew', async () => {
    const { pc, joins, front } = await inTheTalk()
    show('hidden')
    fail(pc)
    show('visible')
    useSocketStore().transport().reconnectCount.value++
    await front()
    expect(joins()).toEqual([])
  })

  it('is made anew once, and then the member is told', async () => {
    const { pc, joins, kicked, front } = await inTheTalk()
    show('hidden')
    fail(pc)
    await front()
    kicked('connection_lost')
    await later(1000)
    expect(joins()).toHaveLength(1)
    expect(lostNotices()).toBe(1)
  })
})

it('a Talk that is lost in front is told as before', async () => {
  const { kicked, joins } = await inTheTalk()
  await later(60_000)
  kicked('connection_lost')
  await later(1000)
  expect(joins()).toEqual([])
  expect(lostNotices()).toBe(1)
})
