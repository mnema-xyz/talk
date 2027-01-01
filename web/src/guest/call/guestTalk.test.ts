import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakePC, GROUP, grantMic, installHarness, installRecordingCall, micRequests, SFU_OFFER } from '../../talk/composables/useWebRTC.harness.fixture'
import { t } from '../../i18n'
import { deCall, enCall } from 'virtual:guest-call-locales'
import { present } from '../../media-test.fixture'
import { useVoiceStore } from '../../stores/voice'
import { HANDOVER_MS } from '../../talk/composables/webrtc/micHandover'
import { save as saveNote, STORAGE_KEY } from '../../talk/lib/voiceSession'
import type { GuestMe } from '../../types/rest'
import { setGuestLocale } from '../lib/guestI18n'
import type { GuestLiveEvent, GuestLiveStatus } from '../lib/guestLive'
import { handOver, openGuestTalk, type GuestTalk } from './guestTalk'

// A guest's call on a fake socket: the same frames as a member's, on the guests' route.

const TALK = '33333333-3333-4333-8333-333333333333'
const ME: GuestMe = {
  id: '22222222-2222-4222-8222-ffffffffffff', name: 'Max', membership: 'none', place: { scope: 'talk', name: 'Game night' }, channel_id: TALK,
  can_write: true, can_react: true, can_speak: true, entered_at: '2026-12-25T10:00:00Z', ends_at: '2026-12-25T22:00:00Z'
}

class FakeSocket {
  static all: FakeSocket[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event?: { code?: number }) => void) | null = null
  sent: { type: string, payload: Record<string, unknown> }[] = []
  closed = false
  constructor(readonly url: string) { FakeSocket.all.push(this) }
  send(data: string) { this.sent.push(JSON.parse(data) as FakeSocket['sent'][number]) }
  close() { this.closed = true }
  tell(type: string, payload: unknown) { this.onmessage?.({ data: JSON.stringify({ type, payload }) }) }
  types() { return this.sent.map(frame => frame.type).filter(type => type !== 'ping') }
}

const socket = () => present(FakeSocket.all.at(-1))
const settled = () => new Promise(resolve => setTimeout(resolve, 0))

installHarness()

let open: GuestTalk[] = []
let call: ReturnType<typeof installRecordingCall>

function visit(checkVisit: () => Promise<boolean | null> = async () => true, me = ME) {
  const talk = openGuestTalk(me, checkVisit)
  open.push(talk)
  const events: GuestLiveEvent[] = []
  const statuses: GuestLiveStatus[] = []
  talk.live.onEvent(ev => events.push(ev))
  talk.live.onStatus(status => statuses.push(status))
  talk.live.connect()
  socket().onopen?.()
  return { ...talk, events, statuses }
}

const joined = () => vi.waitFor(() => expect(socket().types()).toContain('voice_join'))

beforeEach(() => {
  setGuestLocale('en')
  FakeSocket.all = []
  vi.stubGlobal('WebSocket', FakeSocket)
  call = installRecordingCall()
})
afterEach(() => {
  for (const talk of open) talk.live.disconnect()
  open = []
})

describe('a guest in a Talk', () => {
  it('asks for the microphone first, joins the media group with it and says when they mute', async () => {
    const talk = visit()
    expect(socket().url).toContain('/api/guest/ws')
    expect(talk.call.detectEnvironment()).toBe('idle')
    const asked = talk.call.requestMicrophone()
    expect(talk.call.state.micState).toBe('prompting')
    const mic = await grantMic()
    expect(await asked).toBe('granted')
    talk.live.joinTalk()
    await joined()
    expect(present(socket().sent.find(frame => frame.type === 'voice_join')).payload).toMatchObject({ channel_id: TALK, media: 2, group: GROUP })
    expect(call.start).toHaveBeenCalledWith(TALK, ME.id)
    expect(micRequests).toHaveLength(0)
    expect(FakePC.instances).toHaveLength(1)
    expect(fetch).toHaveBeenCalledWith('/api/guest/webrtc/config', expect.anything())
    // No pictures: the page has no place for them.
    expect(socket().sent.find(frame => frame.type === 'webrtc_subscribe')?.payload).toEqual({ kind: 'camera', all: true, on: false })

    await settled()
    talk.call.toggleMute()
    await settled()
    expect(talk.call.state).toMatchObject({ micState: 'granted', muted: true })
    expect(socket().sent.at(-1)).toEqual({ type: 'voice_mute_state', payload: { muted: true, deafened: false } })
    talk.call.toggleDeafen()
    expect(talk.call.state.deafened).toBe(true)

    talk.live.leaveTalk()
    expect(socket().types().at(-1)).toBe('voice_leave')
    expect(present(FakePC.instances[0]).closed).toBe(true)
    expect(call.stop).toHaveBeenCalled()
    expect(present(mic.getAudioTracks()[0]).stop).toHaveBeenCalled()
    expect(talk.events.filter(ev => ev.type === 'voice_kicked')).toEqual([])
  })

  it('opens no microphone for who only listens, and puts one on the running call when they ask for it', async () => {
    const talk = visit()
    talk.call.chooseListenOnly()
    talk.live.joinTalk()
    await joined()
    expect(micRequests).toHaveLength(0)
    expect(talk.call.state).toMatchObject({ micState: 'listen_only', muted: true })
    expect(socket().sent.filter(frame => frame.type === 'voice_mute_state').at(-1)?.payload).toEqual({ muted: true, deafened: false })
    talk.call.toggleMute()
    expect(talk.call.state.muted).toBe(true)

    const asked = talk.call.requestMicrophone()
    const mic = await grantMic()
    expect(await asked).toBe('granted')
    expect(talk.call.state).toMatchObject({ micState: 'granted', muted: false })
    talk.live.joinTalk()
    await settled()
    expect(socket().types().filter(type => type === 'voice_join')).toHaveLength(1)

    // The right to speak is taken away: the microphone closes, the call goes on.
    talk.call.chooseListenOnly()
    expect(present(mic.getAudioTracks()[0]).stop).toHaveBeenCalled()
    expect(talk.call.state).toMatchObject({ micState: 'listen_only', muted: true })
    expect(present(FakePC.instances[0]).closed).toBe(false)
  })

  it('lets go of a microphone that the browser gives after the guest chose to listen, or that it refused', async () => {
    const talk = visit()
    const asked = talk.call.requestMicrophone()
    talk.call.chooseListenOnly()
    const late = await grantMic()
    expect(await asked).toBe('listen_only')
    expect(present(late.getAudioTracks()[0]).stop).toHaveBeenCalled()

    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'NotAllowedError' }))
    expect(await talk.call.requestMicrophone()).toBe('denied')
    expect(talk.call.state.muted).toBe(true)

    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })
    expect(await talk.call.requestMicrophone()).toBe('in_app_blocked')
    expect(talk.call.detectEnvironment()).toBe('in_app_blocked')
  })

  it.each([
    [{ muted: false, deafened: false }, 'granted', 1],
    [{ muted: true, deafened: false }, 'listen_only', 0]
  ] as const)('goes on after a reload without a question, as it was: %o', async (sound, micState, requests) => {
    saveNote(TALK, { user: ME.id, ...sound })
    const talk = visit()
    expect(talk.call.detectEnvironment()).toBe(micState)
    talk.live.joinTalk()
    if (requests) await grantMic()
    await joined()
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(requests)
    await vi.waitFor(() => expect(talk.call.state).toMatchObject({ micState, muted: sound.muted }))
  })

  it('asks again when another visit of this tab was in the Talk', () => {
    saveNote(TALK, { user: 'somebody-else', muted: false, deafened: false })
    expect(visit().call.detectEnvironment()).toBe('idle')
  })

  it('comes back after the socket dropped and asks whether the visit still stands', async () => {
    vi.useFakeTimers()
    try {
      const talk = visit()
      talk.call.chooseListenOnly()
      talk.live.joinTalk()
      await vi.advanceTimersByTimeAsync(100)
      socket().onclose?.({ code: 1006 })
      expect(talk.statuses.at(-1)).toBe('reconnecting')
      expect(call.lost).toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1100)
      expect(FakeSocket.all).toHaveLength(2)
      socket().onopen?.()
      await vi.advanceTimersByTimeAsync(100)
      expect(present(socket().sent.find(frame => frame.type === 'voice_join')).payload).toMatchObject({ resume: true })
    } finally { vi.useRealTimers() }
  })

  it('takes a new connection at once when the network returns or the call needs one, and none after the page let go', async () => {
    vi.useFakeTimers()
    try {
      const talk = visit()
      talk.call.chooseListenOnly()
      talk.live.joinTalk()
      await vi.advanceTimersByTimeAsync(100)
      // A message of the server is missing: only a new connection helps.
      call.tell.reconnect()
      expect(present(FakeSocket.all[0]).closed).toBe(true)
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(FakeSocket.all).toHaveLength(2)
      socket().onopen?.()
      expect(talk.statuses.slice(-2)).toEqual(['reconnecting', 'open'])

      talk.live.disconnect()
      talk.live.disconnect()
      expect(talk.statuses.filter(status => status === 'closed')).toHaveLength(1)
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(2500)
      expect(FakeSocket.all).toHaveLength(2)
    } finally { vi.useRealTimers() }
  })

  it('tells the page when the visit is over although the server could not say so', async () => {
    vi.useFakeTimers()
    try {
      const talk = visit(async () => false)
      socket().onclose?.({ code: 1006 })
      await vi.advanceTimersByTimeAsync(5000)
      expect(FakeSocket.all).toHaveLength(1)
      expect(talk.events.at(-1)).toMatchObject({ type: 'guest_state', payload: { ended: 'over' } })
    } finally { vi.useRealTimers() }
  })

  it('passes the frames of the server to the call and to the page', async () => {
    const talk = visit()
    talk.call.chooseListenOnly()
    talk.live.joinTalk()
    await joined()
    const anna = { id: '11111111-1111-4111-8111-111111111111', username: '', display_name: 'Anna', bio: '', status_text: '', locale: '', role: 'user', created_at: '2026-01-01T00:00:00Z', joined_at: '2026-12-25T10:00:00Z', muted: false, deafened: false }
    socket().tell('voice_snapshot', { [TALK]: { [anna.id]: anna } })
    expect(talk.events.at(-1)).toMatchObject({ type: 'voice_snapshot', payload: { participants: [{ displayName: 'Anna' }] } })
    socket().tell('media_later', { channel_id: TALK, n: 1, body: {} })
    socket().tell('nonsense', {})
    socket().onmessage?.({ data: 'not json' })
    talk.live.sendTyping()
    expect(socket().sent.at(-1)).toEqual({ type: 'typing', payload: { channel_id: TALK } })

    // Sent out: the call ends here too, and the page says it in its own words.
    socket().tell('voice_kicked', { channel_id: TALK, reason: 'joined_elsewhere' })
    expect(present(FakePC.instances[0]).closed).toBe(true)
    expect(talk.events.filter(ev => ev.type === 'voice_kicked')).toEqual([{ type: 'voice_kicked', payload: { reason: 'joined_elsewhere' } }])
    expect(talk.call.state.notice).toBe('')
  })

  it('says that the seat is lost, and why, when no keys can be made', async () => {
    call.enter.mockResolvedValue(null)
    const talk = visit()
    talk.call.chooseListenOnly()
    talk.live.joinTalk()
    await vi.waitFor(() => expect(talk.events.at(-1)).toEqual({ type: 'voice_kicked', payload: { reason: 'media_unavailable' } }))
    expect(talk.call.state.notice).not.toBe('')
    expect(talk.call.state.notice).not.toContain('voice.')
    expect(present(FakeSocket.all[0]).types()).not.toContain('voice_join')
  })

  it('closes the microphone it was given when the browser cannot seal, or the guest leaves before the join took it', async () => {
    const canSeal = vi.fn(async () => false)
    Object.assign(call, { canSeal })
    const talk = visit()
    const asked = talk.call.requestMicrophone()
    const refused = await grantMic()
    await asked
    talk.live.joinTalk()
    await vi.waitFor(() => expect(present(refused.getAudioTracks()[0]).stop).toHaveBeenCalled())
    expect(talk.events.at(-1)).toEqual({ type: 'voice_kicked', payload: { reason: 'media_unavailable' } })

    canSeal.mockResolvedValue(true)
    let config!: (response: unknown) => void
    vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { config = resolve as typeof config }))
    const again = talk.call.requestMicrophone()
    const left = await grantMic()
    await again
    talk.live.joinTalk()
    await vi.waitFor(() => expect(call.start).toHaveBeenCalled())
    talk.live.leaveTalk()
    config({ ok: true, json: async () => ({ ice_servers: [] }) })
    await vi.waitFor(() => expect(present(left.getAudioTracks()[0]).stop).toHaveBeenCalled())
  })

  it.each([
    { name: 'the right to speak is taken away', act: (talk: ReturnType<typeof visit>) => talk.call.chooseListenOnly(), joins: 1 },
    { name: 'the guest leaves', act: (talk: ReturnType<typeof visit>) => talk.call.leave(), joins: 0 }
  ])('stops a microphone at once that the join was still opening when $name', async ({ act, joins }) => {
    saveNote(TALK, { user: ME.id, muted: false, deafened: false })
    const talk = visit()
    talk.call.detectEnvironment()
    talk.live.joinTalk()
    await vi.waitFor(() => expect(micRequests).toHaveLength(1))
    act(talk)
    const late = await grantMic()
    await vi.waitFor(() => expect(present(late.getAudioTracks()[0]).stop).toHaveBeenCalled())
    await settled()
    expect(socket().types().filter(type => type === 'voice_join')).toHaveLength(joins)
    expect(talk.call.state.muted).toBe(true)
  })

  it('keeps the microphone closed when the right to speak goes while the join waits for the media group', async () => {
    let entered!: (group: typeof GROUP) => void
    call.enter.mockReturnValueOnce(new Promise(resolve => { entered = resolve }))
    // After a reload the join opens the microphone itself.
    saveNote(TALK, { user: ME.id, muted: false, deafened: false })
    const talk = visit()
    talk.call.detectEnvironment()
    talk.live.joinTalk()
    const mic = await grantMic()
    await vi.waitFor(() => expect(call.enter).toHaveBeenCalled())
    talk.call.chooseListenOnly()
    // At once, not only when the join goes on.
    expect(present(mic.getAudioTracks()[0]).stop).toHaveBeenCalled()
    entered(GROUP)
    await joined()
    await settled()
    expect(present(FakePC.instances[0]).senders.filter(sender => sender.track?.kind === 'audio')).toHaveLength(0)
    expect(talk.call.state).toMatchObject({ micState: 'listen_only', muted: true })
  })

  it('keeps the microphone closed when the right to speak goes while the join still checks what the browser can seal', async () => {
    let able!: (yes: boolean) => void
    Object.assign(call, { canSeal: () => new Promise<boolean>(resolve => { able = resolve }) })
    saveNote(TALK, { user: ME.id, muted: false, deafened: false })
    const talk = visit()
    talk.call.detectEnvironment()
    talk.live.joinTalk()
    await vi.waitFor(() => expect(able).toBeDefined())
    talk.call.chooseListenOnly()
    able(true)
    // A browser that remembers the permission answers without asking.
    const mic = await grantMic()
    await joined()
    await settled()
    expect(present(mic.getAudioTracks()[0]).stop).toHaveBeenCalled()
    expect(present(FakePC.instances[0]).senders.filter(sender => sender.track?.kind === 'audio')).toHaveLength(0)
    expect(talk.call.state).toMatchObject({ micState: 'listen_only', muted: true })
  })

  describe('whose page loaded again a moment ago in WebKit', () => {
    // Every test is a page of its own, hours after the one before.
    let today = Date.UTC(2026, 0, 1)
    beforeEach(() => {
      today += 3_600_000
      vi.useFakeTimers()
      vi.setSystemTime(today)
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')
    })

    async function back(muted = false) {
      saveNote(TALK, { user: ME.id, muted, deafened: false })
      const talk = visit()
      talk.call.detectEnvironment()
      talk.live.joinTalk()
      await vi.advanceTimersByTimeAsync(0)
      expect(socket().types()).toContain('voice_join')
      return talk
    }

    it('is in the Talk at once, mutes and unmutes while the microphone is on its way, and is asked for it once', async () => {
      const talk = await back()
      expect(talk.call.state).toMatchObject({ micState: 'granted', muted: false })
      talk.call.toggleMute()
      expect(talk.call.state).toMatchObject({ micState: 'granted', muted: true })
      await vi.advanceTimersByTimeAsync(HANDOVER_MS - 1)
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await grantMic()
      await vi.advanceTimersByTimeAsync(100)
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1)
      expect(present(present(useVoiceStore().localAudioStream).getAudioTracks()[0]).enabled).toBe(false)
      expect(talk.call.state).toMatchObject({ micState: 'granted', muted: true })
    })

    it('has no microphone on its way any more once they left the Talk', async () => {
      const talk = await back()
      talk.live.leaveTalk()
      expect(talk.call.state.micState).toBe('listen_only')
    })

    it('listens only when the browser gives no microphone in the end', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValue(new DOMException('no', 'NotAllowedError'))
      const talk = await back()
      await vi.advanceTimersByTimeAsync(HANDOVER_MS)
      expect(talk.call.state).toMatchObject({ micState: 'listen_only', muted: true })
    })

    it('opens nothing for a guest who chooses to listen only meanwhile', async () => {
      const talk = await back()
      talk.call.chooseListenOnly()
      expect(talk.call.state).toMatchObject({ micState: 'listen_only', muted: true })
      await vi.advanceTimersByTimeAsync(HANDOVER_MS)
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
    })

    it('opens the microphone of a guest who came back without it, and asks for it at once, not too early either', async () => {
      const talk = await back(true)
      expect(talk.call.state).toMatchObject({ micState: 'listen_only', muted: true })
      const asked = talk.call.requestMicrophone()
      await vi.advanceTimersByTimeAsync(HANDOVER_MS - 1)
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await grantMic()
      expect(await asked).toBe('granted')
    })

    it('opens nothing for a guest who asks for it and leaves before it may be opened', async () => {
      const talk = await back(true)
      void talk.call.requestMicrophone()
      talk.call.leave()
      await vi.advanceTimersByTimeAsync(HANDOVER_MS)
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
    })
  })

  it('goes on listening in a Talk their browser cannot protect, also when they ask for the microphone', async () => {
    installRecordingCall(false)
    const talk = visit()
    talk.call.chooseListenOnly()
    talk.live.joinTalk()
    await joined()
    socket().tell('webrtc_offer', { type: 'offer', sdp: SFU_OFFER })
    await vi.waitFor(() => expect(talk.call.state.notice).toBe(t('voice.mediaUnprotected')))
    const asked = talk.call.requestMicrophone()
    const mic = await grantMic()
    await asked
    expect(present(mic.getAudioTracks()[0]).stop).toHaveBeenCalled()
    expect(useVoiceStore().localAudioStream).toBeNull()
    expect(talk.call.state).toMatchObject({ micState: 'listen_only', muted: true })
  })

  it('leaves a guest unmuted for the reload when only the unprotected Talk muted them, and muted when they chose to listen', async () => {
    installRecordingCall(false)
    const talk = visit()
    const asked = talk.call.requestMicrophone()
    await grantMic()
    await asked
    talk.live.joinTalk()
    await joined()
    socket().tell('webrtc_offer', { type: 'offer', sdp: SFU_OFFER })
    await vi.waitFor(() => expect(talk.call.state.notice).toBe(t('voice.mediaUnprotected')))
    expect(useVoiceStore().localAudioStream).toBeNull()
    expect(talk.call.state.muted).toBe(true)
    const note = () => {
      window.dispatchEvent(new Event('pagehide'))
      return JSON.parse(present(sessionStorage.getItem(STORAGE_KEY))) as { muted: boolean }
    }
    expect(note().muted).toBe(false)
    talk.call.chooseListenOnly()
    expect(note().muted).toBe(true)
  })

  it('leaves the way back into the Talk for the page after a sign-up', () => {
    handOver(ME.id, TALK, { muted: true, deafened: false })
    window.dispatchEvent(new Event('pagehide'))
    expect(JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null')).toMatchObject({ channelId: TALK, user: ME.id, muted: true })
  })
})

it('has the words for a silent microphone in both languages, not their keys', () => {
  for (const words of [deCall, enCall]) {
    expect(words['audio']).toEqual({ engineStalled: expect.stringMatching(/ /), noAudioDetectedToast: expect.stringMatching(/ /), micHardwareMutedToast: expect.stringMatching(/ /) })
  }
})
