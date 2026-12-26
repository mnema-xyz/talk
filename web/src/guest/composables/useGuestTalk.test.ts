import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nextTick, ref } from 'vue'
import { useGuestTalk } from './useGuestTalk'
import { createFixtureGuestCall } from '../lib/guestCall'
import { createFixtureGuestLive } from '../lib/guestLive'
import { setGuestLocale } from '../lib/guestI18n'
import type { GuestMe } from '../../types/rest'

const TALK_ME: GuestMe = {
  id: 'u-guest',
  name: 'Max',
  membership: 'none',
  place: { scope: 'talk', name: 'Game night' },
  channel_id: 'ch-talk',
  can_write: true,
  can_react: true,
  can_speak: true,
  entered_at: '2026-12-25T10:00:00Z',
  ends_at: '2026-12-25T22:00:00Z'
}

beforeEach(() => { setGuestLocale('en') })

describe('useGuestTalk', () => {
  it('joins seat-first, tracks participants/speaking/mute/timer, and retries after voice_busy', () => {
    vi.useFakeTimers()
    let nowMs = Date.parse('2026-12-25T10:12:48Z')
    const live = createFixtureGuestLive()
    const call = createFixtureGuestCall({ micState: 'granted', muted: false })
    const onSeat = vi.fn()
    const onSeatLost = vi.fn()
    const talk = useGuestTalk({ live, call, me: ref(TALK_ME), now: () => nowMs, onSeat, onSeatLost })
    talk.initGate()
    expect(talk.gate.value).toBe('talk')
    expect(live.joinTalkCount).toBe(1)
    expect(talk.seated.value).toBe(false)
    expect(onSeat).not.toHaveBeenCalled()

    live.push({
      type: 'voice_snapshot',
      payload: {
        participants: [
          { id: 'u-anna', displayName: 'Anna Vogt', avatarUrl: '', isGuest: false, muted: false, deafened: false, speaking: false, joinedAt: '2026-12-25T10:00:00Z' }
        ]
      }
    })
    expect(talk.seated.value).toBe(true)
    expect(onSeat).toHaveBeenCalledTimes(1)
    expect(talk.participants.value.map(p => p.id)).toEqual(['u-anna', 'u-guest'])

    live.push({ type: 'voice_join', payload: { participant: { id: 'u-theo', displayName: 'Theo', avatarUrl: '', isGuest: false, muted: false, deafened: false, speaking: false, joinedAt: '' }, startedAt: '2026-12-25T10:00:00Z' } })
    live.push({ type: 'voice_speaking', payload: { userId: 'u-anna', active: true } })
    live.push({ type: 'voice_mute_state', payload: { userId: 'u-theo', muted: true, deafened: false } })
    expect(talk.participants.value.find(p => p.id === 'u-anna')?.speaking).toBe(true)
    expect(talk.participants.value.find(p => p.id === 'u-theo')?.muted).toBe(true)

    live.push({ type: 'voice_leave', payload: { userId: 'u-theo' } })
    expect(talk.participants.value.some(p => p.id === 'u-theo')).toBe(false)

    expect(talk.elapsedLabel.value).toBe('12:48')
    nowMs += 1000
    vi.advanceTimersByTime(1000)
    expect(talk.elapsedLabel.value).toBe('12:49')

    talk.toggleMute()
    talk.toggleDeafen()
    expect(talk.muted.value).toBe(true)
    expect(talk.deafened.value).toBe(true)

    // The call keeps the seat over a drop of the socket by itself.
    live.push({ type: 'reconnected' })
    expect(live.joinTalkCount).toBe(1)

    live.push({ type: 'voice_kicked', payload: { reason: 'voice_busy' } })
    expect(talk.seated.value).toBe(false)
    expect(onSeatLost).toHaveBeenCalledWith('voice_busy')
    expect(talk.voiceNotice.value).toContain('busy')
    vi.advanceTimersByTime(5000)
    expect(live.joinTalkCount).toBe(2)

    live.push({ type: 'voice_snapshot', payload: { participants: [] } })
    talk.dispose()
    expect(live.leaveTalkCount).toBe(1)
    vi.useRealTimers()
  })

  it('picks in_app, mic, or direct listen-only gate and only joins the Talk after the gate', async () => {
    const live = createFixtureGuestLive()

    const inAppCall = createFixtureGuestCall({ micState: 'in_app_blocked' })
    const inAppTalk = useGuestTalk({ live, call: inAppCall, me: ref(TALK_ME) })
    inAppTalk.initGate()
    expect(inAppTalk.gate.value).toBe('in_app')
    expect(live.joinTalkCount).toBe(0)
    inAppTalk.chooseListenOnly()
    expect(inAppTalk.gate.value).toBe('talk')
    expect(live.joinTalkCount).toBe(1)
    inAppTalk.dispose()

    const micCall = createFixtureGuestCall({ micState: 'idle' }, 'granted')
    const micTalk = useGuestTalk({ live, call: micCall, me: ref(TALK_ME) })
    micTalk.initGate()
    expect(micTalk.gate.value).toBe('mic')
    expect(live.joinTalkCount).toBe(1)
    await micTalk.requestMic()
    expect(micTalk.gate.value).toBe('talk')
    expect(live.joinTalkCount).toBe(2)
    micTalk.dispose()

    const quietCall = createFixtureGuestCall({ micState: 'idle' })
    const quietTalk = useGuestTalk({ live, call: quietCall, me: ref({ ...TALK_ME, can_speak: false }) })
    quietTalk.initGate()
    expect(quietTalk.gate.value).toBe('talk')
    expect(live.joinTalkCount).toBe(3)
    quietTalk.dispose()
  })

  it.each([
    ['voice_taken_over', 'elsewhere'],
    ['joined_elsewhere', 'elsewhere'],
    ['media_unavailable', 'other']
  ] as const)('offers to join again after %s, and only then takes a seat', (reason, loss) => {
    const live = createFixtureGuestLive()
    const talk = useGuestTalk({ live, call: createFixtureGuestCall({ micState: 'granted' }), me: ref(TALK_ME) })
    talk.initGate()
    live.push({ type: 'voice_snapshot', payload: { participants: [] } })
    live.push({ type: 'voice_kicked', payload: { reason } })
    expect(talk.lost.value).toBe(loss)
    expect(talk.seated.value).toBe(false)
    expect(talk.participants.value).toEqual([])

    // A reconnect must not take the seat back from the other page.
    live.push({ type: 'reconnected' })
    expect(live.joinTalkCount).toBe(1)

    talk.rejoin()
    expect(live.joinTalkCount).toBe(2)
    live.push({ type: 'voice_snapshot', payload: { participants: [] } })
    expect(talk.lost.value).toBeNull()
    expect(talk.seated.value).toBe(true)
    talk.dispose()
  })

  it('releases the microphone when the seat or the right to speak is taken, and keeps the choice while the Talk is busy', async () => {
    const live = createFixtureGuestLive()
    const call = createFixtureGuestCall({ micState: 'granted', muted: false })
    const me = ref(TALK_ME)
    const talk = useGuestTalk({ live, call, me })
    talk.initGate()

    live.push({ type: 'voice_kicked', payload: { reason: 'voice_busy' } })
    expect(call.state).toMatchObject({ micState: 'granted', muted: false })

    live.push({ type: 'voice_kicked', payload: { reason: 'voice_taken_over' } })
    expect(call.state.micState).toBe('listen_only')

    await call.requestMicrophone()
    me.value = { ...TALK_ME, can_speak: false }
    await nextTick()
    expect(call.state).toMatchObject({ micState: 'listen_only', muted: true })
    talk.dispose()
  })

  it('says what the call says, and that the microphone was refused in the Talk', async () => {
    const live = createFixtureGuestLive()
    const call = createFixtureGuestCall({ micState: 'listen_only', notice: 'The keys are missing.', soundBlocked: true }, 'denied')
    const talk = useGuestTalk({ live, call, me: ref(TALK_ME) })
    talk.initGate()
    expect(talk.voiceNotice.value).toBe('The keys are missing.')
    expect(talk.soundBlocked.value).toBe(true)
    talk.resumeSound()
    expect(talk.soundBlocked.value).toBe(false)
    talk.toggleMute()
    await vi.waitFor(() => expect(talk.voiceNotice.value).toContain('blocked'))
    expect(talk.gate.value).toBe('talk')
    talk.dispose()
  })
})
