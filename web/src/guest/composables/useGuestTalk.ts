// Talk room state for a guest: seat-first join (voice_join -> voice_snapshot),
// participant list from the live seam, microphone gate (GuestMic vs GuestInApp),
// mute/deafen controls and elapsed Talk clock.
import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import type { GuestMe } from '../../types/rest'
import type { GuestCallClient, GuestMicState } from '../lib/guestCall'
import type { GuestLiveEvent, GuestTalkLive, GuestVoiceParticipant } from '../lib/guestLive'
import { formatElapsed } from '../lib/guestText'
import { t } from '../lib/guestI18n'

export type TalkGate = 'in_app' | 'mic' | 'talk'

const VOICE_BUSY_RETRY_MS = 5000

/** Why the guest has no seat although the visit goes on: another page holds it, or the join was refused. */
export type SeatLoss = 'elsewhere' | 'other' | null

const ELSEWHERE_REASONS = new Set(['voice_taken_over', 'joined_elsewhere'])
// The app ends the visit for these; there is nothing to join again.
const ENDING_REASONS = new Set(['nobody_here', 'room_full'])

export interface UseGuestTalkOptions {
  live: GuestTalkLive
  call: GuestCallClient
  me: Readonly<Ref<GuestMe | null>>
  now?: () => number
  onSeat?: () => void
  onSeatLost?: (reason: string) => void
}

interface TalkCtx {
  live: GuestTalkLive
  call: GuestCallClient
  remoteParticipants: Ref<GuestVoiceParticipant[]>
  startedAt: Ref<string | null>
  voiceNotice: Ref<string>
  gate: Ref<TalkGate>
  seated: Ref<boolean>
  lost: Ref<SeatLoss>
  busyTimer: ReturnType<typeof setTimeout> | undefined
  onSeat?: () => void
  onSeatLost?: (reason: string) => void
}

function updateParticipant(
  list: GuestVoiceParticipant[],
  userId: string,
  patch: Partial<GuestVoiceParticipant>
): GuestVoiceParticipant[] {
  return list.map(p => (p.id === userId ? { ...p, ...patch } : p))
}

function handleVoiceKicked(ctx: TalkCtx, reason: string): void {
  ctx.seated.value = false
  ctx.remoteParticipants.value = []
  ctx.onSeatLost?.(reason)
  // Without a seat nobody can hear them, so the microphone does not stay open.
  // A busy Talk is joined again by itself, with what the guest chose.
  if (reason !== 'voice_busy') ctx.call.chooseListenOnly()
  if (reason === 'voice_busy') {
    ctx.voiceNotice.value = t('guest.talk.voiceBusy')
    clearTimeout(ctx.busyTimer)
    ctx.busyTimer = setTimeout(() => {
      if (ctx.gate.value === 'talk') ctx.live.joinTalk()
    }, VOICE_BUSY_RETRY_MS)
  } else if (!ENDING_REASONS.has(reason)) {
    ctx.lost.value = ELSEWHERE_REASONS.has(reason) ? 'elsewhere' : 'other'
  }
}

function applyTalkEvent(ctx: TalkCtx, ev: GuestLiveEvent): void {
  if (ev.type === 'voice_snapshot') {
    clearTimeout(ctx.busyTimer)
    ctx.voiceNotice.value = ''
    ctx.lost.value = null
    ctx.remoteParticipants.value = ev.payload.participants
    ctx.seated.value = true
    ctx.onSeat?.()
  } else if (ev.type === 'voice_join') {
    const without = ctx.remoteParticipants.value.filter(p => p.id !== ev.payload.participant.id)
    ctx.remoteParticipants.value = [...without, ev.payload.participant]
    if (ev.payload.startedAt && !ctx.startedAt.value) ctx.startedAt.value = ev.payload.startedAt
  } else if (ev.type === 'voice_leave') {
    ctx.remoteParticipants.value = ctx.remoteParticipants.value.filter(p => p.id !== ev.payload.userId)
  } else if (ev.type === 'voice_speaking') {
    ctx.remoteParticipants.value = updateParticipant(ctx.remoteParticipants.value, ev.payload.userId, { speaking: ev.payload.active })
  } else if (ev.type === 'voice_mute_state') {
    ctx.remoteParticipants.value = updateParticipant(ctx.remoteParticipants.value, ev.payload.userId, { muted: ev.payload.muted, deafened: ev.payload.deafened })
  } else if (ev.type === 'voice_rooms') {
    ctx.startedAt.value = ev.payload.startedAt
  } else if (ev.type === 'voice_kicked') {
    handleVoiceKicked(ctx, ev.payload.reason)
  }
}

function mergeSelfParticipant(
  remote: readonly GuestVoiceParticipant[],
  self: GuestMe | null,
  muted: boolean,
  deafened: boolean
): GuestVoiceParticipant[] {
  const list = remote.filter(p => p.id !== self?.id)
  if (!self) return list
  const existing = remote.find(p => p.id === self.id)
  return [...list, {
    id: self.id,
    displayName: self.name,
    avatarUrl: '',
    isGuest: true,
    muted,
    deafened,
    speaking: existing?.speaking ?? false,
    joinedAt: self.entered_at
  }]
}

function resolveInitialGate(canSpeak: boolean, call: GuestCallClient): TalkGate {
  if (!canSpeak) {
    call.chooseListenOnly()
    return 'talk'
  }
  const env = call.detectEnvironment()
  if (env === 'in_app_blocked') return 'in_app'
  return env === 'granted' || env === 'listen_only' ? 'talk' : 'mic'
}

function createTalkCtx(opts: UseGuestTalkOptions): TalkCtx {
  return {
    live: opts.live,
    call: opts.call,
    remoteParticipants: ref<GuestVoiceParticipant[]>([]),
    startedAt: shallowRef<string | null>(null),
    voiceNotice: shallowRef(''),
    gate: shallowRef<TalkGate>('talk'),
    seated: shallowRef(false),
    lost: shallowRef<SeatLoss>(null),
    busyTimer: undefined,
    ...(opts.onSeat ? { onSeat: opts.onSeat } : {}),
    ...(opts.onSeatLost ? { onSeatLost: opts.onSeatLost } : {})
  }
}

export function useGuestTalk(opts: UseGuestTalkOptions) {
  const { live, call, me, now = () => Date.now() } = opts
  const ctx = createTalkCtx(opts)
  const tickNow = shallowRef(now())
  const micState = shallowRef<GuestMicState>(call.state.micState)
  const muted = shallowRef(call.state.muted)
  const deafened = shallowRef(call.state.deafened)
  const callNotice = shallowRef(call.state.notice)
  const soundBlocked = shallowRef(call.state.soundBlocked)

  const canSpeak = computed(() => !!me.value?.can_speak)
  // Without a seat they are not in the Talk, so neither shown nor counted there.
  const participants = computed(() => (ctx.seated.value ? mergeSelfParticipant(ctx.remoteParticipants.value, me.value, muted.value, deafened.value) : []))
  const elapsedLabel = computed(() => {
    const startMs = ctx.startedAt.value ? Date.parse(ctx.startedAt.value) : Number.NaN
    return Number.isNaN(startMs) ? '' : formatElapsed((tickNow.value - startMs) / 1000)
  })

  const clockTimer = setInterval(() => { tickNow.value = now() }, 1000)
  const unsubCall = call.subscribe(next => {
    micState.value = next.micState
    muted.value = next.muted
    deafened.value = next.deafened
    callNotice.value = next.notice
    soundBlocked.value = next.soundBlocked
  })
  const unsubLive = live.onEvent(ev => applyTalkEvent(ctx, ev))

  const enterTalkRoom = () => { ctx.gate.value = 'talk'; live.joinTalk() }

  // The right to speak can be taken away during a visit.
  const stopRights = watch(canSpeak, allowed => {
    if (allowed) return
    call.chooseListenOnly()
    if (ctx.gate.value !== 'talk') enterTalkRoom()
  })

  async function requestMic(): Promise<void> {
    ctx.voiceNotice.value = ''
    const result = await call.requestMicrophone()
    if (result === 'granted') enterTalkRoom()
    else if (result === 'in_app_blocked') ctx.gate.value = 'in_app'
    else if (result === 'denied' && ctx.gate.value === 'talk') ctx.voiceNotice.value = t('guest.mic.deniedInTalk')
  }

  return {
    participants, startedAt: ctx.startedAt, elapsedLabel, micState, muted, deafened,
    gate: ctx.gate, seated: ctx.seated, lost: ctx.lost, canSpeak, soundBlocked,
    voiceNotice: computed(() => ctx.voiceNotice.value || callNotice.value),
    initGate: () => {
      const next = resolveInitialGate(canSpeak.value, call)
      ctx.gate.value = next
      if (next === 'talk') live.joinTalk()
    },
    requestMic,
    rejoin: () => { ctx.lost.value = null; live.joinTalk() },
    chooseListenOnly: () => { call.chooseListenOnly(); enterTalkRoom() },
    toggleMute: () => {
      if (!canSpeak.value) return
      if (micState.value === 'granted') call.toggleMute()
      else void requestMic()
    },
    toggleDeafen: () => call.toggleDeafen(),
    resumeSound: () => call.resumeSound(),
    dispose: () => {
      stopRights()
      clearInterval(clockTimer)
      clearTimeout(ctx.busyTimer)
      if (ctx.seated.value) live.leaveTalk()
      ctx.seated.value = false
      unsubCall()
      unsubLive()
      call.leave()
    }
  }
}
