import { describe, it, expect, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { channelFixture } from '../../test-fixtures.fixture'
import { clock } from '../../lib/media/clock'
import { useSocketStore } from '../../stores/socket'
import { grantMic, installHarness, joined, setup, joinOf, comesBack } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

const of = (sent: { type: string, payload?: unknown }[], type: string) => sent.filter(e => e.type === type)

// These tests jump the wall clock to age the TURN credential. The server itself was just here.
function serverJustHeard() {
  useSocketStore().transport().lastHeard = { mono: clock.now(), wall: clock.wall() }
}

// What a dropped realtime socket costs a call (webrtc/socketGap.ts).
describe('a lobby join before the realtime socket is up', () => {
  it('asks for the Talk once the socket is up, not into the void', async () => {
    const { rtc, chat, sent } = setup()
    chat.uncategorized = [channelFixture({ id: 'lobby', is_lobby: true, type: 'voice' })]
    chat.isConnected = false
    void rtc.joinVoiceChannel('lobby')
    await flushPromises()
    expect(of(sent, 'voice_join')).toEqual([])
    chat.isConnected = true
    await flushPromises()
    expect(of(sent, 'voice_join')).toEqual([{ type: 'voice_join', payload: { channel_id: 'lobby', media: 2, tab: expect.any(String) } }])
  })

  it('asks for nothing when the member gave up meanwhile', async () => {
    const { rtc, chat, sent } = setup()
    chat.uncategorized = [channelFixture({ id: 'lobby', is_lobby: true, type: 'voice' })]
    chat.isConnected = false
    void rtc.joinVoiceChannel('lobby')
    await flushPromises()
    rtc.leaveVoiceChannel()
    chat.isConnected = true
    await flushPromises()
    expect(of(sent, 'voice_join')).toEqual([])
  })
})

describe('a reconnect during the microphone prompt', () => {
  it('sends one join, no resume for a join that was never sent', async () => {
    const { rtc, chat, sent } = setup()
    const join = rtc.joinVoiceChannel('ch-1')
    // The socket drops and comes back while the browser still asks for the microphone.
    chat.isConnected = false
    chat.isConnected = true
    rtc.rejoinAfterReconnect()
    await grantMic()
    await join
    expect(of(sent, 'voice_join')).toEqual([joinOf('ch-1')])
  })

  it('resumes the call after its join went out', async () => {
    const { rtc, sent } = await joined()
    await comesBack(rtc)
    expect(of(sent, 'voice_join').at(-1)).toEqual(joinOf('ch-1', { resume: true }))
  })
})

describe('a resume after the TURN credential may have run out', () => {
  it('fetches a fresh ICE config before the new connection is set up', async () => {
    const { rtc, sent } = await joined()
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockClear()
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 60 * 1000 })
    serverJustHeard()
    try {
      rtc.rejoinAfterReconnect()
      await flushPromises()
      expect(fetchMock).toHaveBeenCalledWith('/api/webrtc/config', expect.anything())
      expect(of(sent, 'voice_join').at(-1)).toEqual(joinOf('ch-1', { resume: true }))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a resume whose ICE config request stalls', () => {
  const resumes = (sent: { type: string, payload?: unknown }[]) => of(sent, 'voice_join').filter(e => (e.payload as { resume?: boolean }).resume)

  async function oldCall() {
    const ctx = await joined()
    vi.mocked(fetch).mockClear()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() + 2 * 60 * 60 * 1000 })
    serverJustHeard()
    return ctx
  }

  it('resumes with the config it has when the request never settles', async () => {
    const { rtc, sent } = await oldCall()
    try {
      let answer: (res: Response) => void = () => {}
      vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve }))
      rtc.rejoinAfterReconnect()
      await vi.advanceTimersByTimeAsync(3900)
      expect(resumes(sent)).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(200)
      expect(resumes(sent)).toHaveLength(1)
      // The request is cached module-wide: settle it so later tests do not wait for it.
      answer(new Response('{}', { status: 500 }))
      await vi.advanceTimersByTimeAsync(10)
    } finally { vi.useRealTimers() }
  })

  it('resumes once when the answer comes after the limit', async () => {
    const { rtc, sent } = await oldCall()
    try {
      let answer: (res: Response) => void = () => {}
      vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve }))
      rtc.rejoinAfterReconnect()
      await vi.advanceTimersByTimeAsync(4100)
      expect(resumes(sent)).toHaveLength(1)
      answer(new Response(JSON.stringify({ ice_servers: [] }), { status: 200 }))
      await vi.advanceTimersByTimeAsync(10)
      expect(resumes(sent)).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })
})

describe('a new join whose ICE config request stalls', () => {
  it('joins with the servers it has after the limit, and a late answer changes nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() + 3 * 60 * 60 * 1000 })
    try {
      const { rtc, sent } = setup()
      let answer: (res: Response) => void = () => {}
      vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve }))
      const join = rtc.joinVoiceChannel('ch-1')
      await vi.advanceTimersByTimeAsync(3900)
      expect(of(sent, 'voice_join')).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(200)
      await grantMic()
      await join
      expect(of(sent, 'voice_join')).toHaveLength(1)
      // The request is cached module-wide: settle it so later tests do not wait for it.
      answer(new Response('{}', { status: 500 }))
      await vi.advanceTimersByTimeAsync(10)
      expect(of(sent, 'voice_join')).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })
})

describe('leaving while connected', () => {
  it('sends voice_leave with channel_id and tab when join was sent', async () => {
    const { rtc, sent } = await joined()
    const before = sent.length
    rtc.leaveVoiceChannel()
    expect(sent.slice(before)).toEqual([{ type: 'voice_leave', payload: { channel_id: 'ch-1', tab: expect.any(String) } }])
  })

  it('sends empty voice_leave when no join was sent', async () => {
    const { rtc, sent } = setup()
    void rtc.joinVoiceChannel('ch-1')
    await flushPromises()
    const before = sent.length
    rtc.leaveVoiceChannel()
    expect(sent.slice(before)).toEqual([{ type: 'voice_leave', payload: {} }])
  })
})

describe('leaving while the socket is down', () => {
  it('sends one voice_leave with channel_id and tab after reconnect and no voice_join', async () => {
    const { rtc, chat, sent } = await joined()
    chat.isConnected = false
    rtc.leaveVoiceChannel()
    const before = sent.length
    chat.isConnected = true
    rtc.rejoinAfterReconnect()
    const after = sent.slice(before)
    expect(after).toEqual([{ type: 'voice_leave', payload: { channel_id: 'ch-1', tab: expect.any(String) } }])
    expect(after.some(e => e.type === 'voice_join')).toBe(false)
  })

  it('owes nothing when a join was never sent', async () => {
    const { rtc, chat, sent } = setup()
    chat.isConnected = false
    void rtc.joinVoiceChannel('ch-1')
    await flushPromises()
    rtc.leaveVoiceChannel()
    const before = sent.length
    chat.isConnected = true
    rtc.rejoinAfterReconnect()
    expect(sent.slice(before)).toEqual([])
  })

  it('clears the owed leave when a later join occurs', async () => {
    const { rtc, chat, sent } = await joined()
    chat.isConnected = false
    rtc.leaveVoiceChannel()
    chat.isConnected = true
    const join2 = rtc.joinVoiceChannel('ch-2')
    await grantMic()
    await join2
    rtc.leaveVoiceChannel()
    const before = sent.length
    chat.isConnected = false
    chat.isConnected = true
    rtc.rejoinAfterReconnect()
    expect(sent.slice(before)).toEqual([])
  })

  it('sends nothing more on a second reconnect', async () => {
    const { rtc, chat, sent } = await joined()
    chat.isConnected = false
    rtc.leaveVoiceChannel()
    chat.isConnected = true
    rtc.rejoinAfterReconnect()
    const before = sent.length
    rtc.rejoinAfterReconnect()
    expect(sent.slice(before)).toEqual([])
  })
})
