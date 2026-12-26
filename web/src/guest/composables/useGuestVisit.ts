// A running visit: the socket, the messages and, in a Talk, the call. It starts when the door lets somebody in and
// takes everything down again when the visit ends, whoever ended it.
import { shallowRef, type Ref } from 'vue'
import type { GuestMe } from '../../types/rest'
import { within } from '../../shared/lib/within'
import type { GuestApi } from '../lib/guestApi'
import type { GuestCallClient } from '../lib/guestCall'
import { createGuestLiveSocket, type GuestLiveClient, type GuestLiveStatus, type GuestTalkLive } from '../lib/guestLive'
import { endKindFromSocketReason, type GuestEndKind } from '../lib/guestRules'
import type { useGuestDoor } from './useGuestDoor'
import { useGuestMessages } from './useGuestMessages'
import { useGuestTalk } from './useGuestTalk'

type Door = Pick<ReturnType<typeof useGuestDoor>, 'me' | 'updateRights' | 'endVisit'>
type Messages = ReturnType<typeof useGuestMessages>
type Talk = ReturnType<typeof useGuestTalk>
interface TalkParts { live: GuestTalkLive; call: GuestCallClient }

export interface UseGuestVisitOptions {
  api: GuestApi
  door: Door
  /** Tests bring their own socket and call. */
  liveFactory?: ((me: GuestMe) => GuestLiveClient) | undefined
  callFactory?: (() => GuestCallClient) | undefined
  /** The visit ended because the guest became a member. */
  onSignedUp: () => void
}

/** How long the code of the call may take to load before the page offers to try again. */
const LOAD_LIMIT_MS = 30_000

const loadTalk = () => import('../call/guestTalk')

interface Running {
  live: GuestLiveClient
  messages: Messages
  talk: Talk | null
  stop: () => void
}

interface VisitCtx extends UseGuestVisitOptions {
  running: Running | null
  /** Counts the starts and ends, so that code that loads late starts nothing. */
  turn: number
  liveStatus: Ref<GuestLiveStatus>
  messages: Ref<Messages | null>
  talk: Ref<Talk | null>
  loadFailed: Ref<boolean>
}

function teardown(ctx: VisitCtx): void {
  ctx.turn++
  const { running } = ctx
  ctx.running = null
  running?.stop()
  running?.talk?.dispose()
  running?.messages.dispose()
  running?.live.disconnect()
  ctx.messages.value = null
  ctx.talk.value = null
  ctx.loadFailed.value = false
  ctx.liveStatus.value = 'closed'
}

function end(ctx: VisitCtx, kind: GuestEndKind): void {
  teardown(ctx)
  ctx.door.endVisit(kind)
}

// A visit that ended while the socket was down sends no guest_state: the server
// only refuses the next connection, so ask whether the visit still stands.
async function endIfOver(ctx: VisitCtx, live: GuestLiveClient): Promise<void> {
  const visit = await ctx.api.getMe().catch(() => undefined)
  if (visit === null && ctx.running?.live === live) end(ctx, 'over')
}

function follow(ctx: VisitCtx, live: GuestLiveClient): () => void {
  const stopStatus = live.onStatus(status => {
    ctx.liveStatus.value = status
    if (status === 'reconnecting') void endIfOver(ctx, live)
  })
  const stopState = live.onEvent(ev => {
    if (ev.type !== 'guest_state') return
    ctx.door.updateRights(ev.payload)
    if (!ev.payload.ended) return
    if (ev.payload.ended !== 'signed_up') { end(ctx, endKindFromSocketReason(ev.payload.ended)); return }
    teardown(ctx)
    ctx.onSignedUp()
  })
  return () => { stopStatus(); stopState() }
}

function run(ctx: VisitCtx, live: GuestLiveClient, inTalk?: TalkParts): void {
  const { api, door } = ctx
  const messages = useGuestMessages({
    api, live, me: door.me,
    resolveName: id => ctx.talk.value?.participants.value.find(p => p.id === id)?.displayName ?? ''
  })
  const talk = inTalk
    ? useGuestTalk({
      ...inTalk,
      me: door.me,
      onSeat: () => { void messages.loadInitial() },
      onSeatLost: reason => {
        messages.clear()
        if (reason === 'nobody_here' || reason === 'room_full') end(ctx, reason === 'room_full' ? 'full' : 'nobody_here')
      }
    })
    : null
  ctx.running = { live, messages, talk, stop: follow(ctx, live) }
  ctx.messages.value = messages
  ctx.talk.value = talk
  live.connect()
  if (talk) talk.initGate()
  else void messages.loadInitial()
}

/** The call is loaded now and not at the door, which has to open fast on a phone. */
async function startTalk(ctx: VisitCtx, me: GuestMe): Promise<void> {
  const mine = ctx.turn
  const module = await within(loadTalk(), LOAD_LIMIT_MS, null).catch(() => null)
  if (mine !== ctx.turn) return
  if (!module) { ctx.loadFailed.value = true; return }
  const parts = module.openGuestTalk(me, () => ctx.api.getMe().then(visit => visit !== null, () => null))
  run(ctx, parts.live, parts)
}

function start(ctx: VisitCtx, me: GuestMe): void {
  teardown(ctx)
  const { scope } = me.place
  if (ctx.liveFactory) {
    const live = ctx.liveFactory(me)
    run(ctx, live, scope === 'talk' && ctx.callFactory ? { live: live as GuestTalkLive, call: ctx.callFactory() } : undefined)
  } else if (scope === 'talk') void startTalk(ctx, me)
  else run(ctx, createGuestLiveSocket({ channelId: me.channel_id, scope }))
}

export function useGuestVisit(options: UseGuestVisitOptions) {
  const ctx: VisitCtx = {
    ...options,
    running: null,
    turn: 0,
    liveStatus: shallowRef<GuestLiveStatus>('closed'),
    messages: shallowRef<Messages | null>(null),
    talk: shallowRef<Talk | null>(null),
    loadFailed: shallowRef(false)
  }
  return {
    liveStatus: ctx.liveStatus,
    messages: ctx.messages,
    talk: ctx.talk,
    /** The code of the call did not load. */
    loadFailed: ctx.loadFailed,
    start: (me: GuestMe) => start(ctx, me),
    stop: () => teardown(ctx)
  }
}

/** The members' app goes on with the call that a new member had as a guest. */
export async function handOverCall(me: GuestMe, sound: { muted: boolean; deafened: boolean }): Promise<void> {
  const module = await within(loadTalk(), LOAD_LIMIT_MS, null).catch(() => null)
  module?.handOver(me.id, me.channel_id, sound)
}
