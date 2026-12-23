// Whom the Talk I am in still waits for after the server restarted.
//
// A server that restarts forgets who sits in which Talk. The list a client gets
// when its own connection is back names only those who came back before it: a
// member missing there has not left, its connection is on its way. The call's
// encryption group must not take such a member out: every returning client
// would take out everybody else, each in a group of its own, and the Talk would
// be split with nobody having left.
//
// So for as long as the server itself keeps the seat of a member whose
// connection dropped, a member the restarted server does not list yet is
// awaited: this client does not start removing it from the group. It is a wait
// and no membership: nobody is let in for being awaited, and what other members
// may do to the group is judged by the server's list alone. The wait ends at
// once when the member is listed again (in whatever Talk), leaves, or is no
// member of the community any more (see the reader of `awaited` in
// talk/composables/webrtc/watchers.ts).
//
// Whatever is not certain counts against waiting: then my seat is gone, and the
// call drops the keys it has and joins the group anew (`seatLost`).
import { msSince, type Moment } from '../../shared/lib/moment'
import type { VoiceState } from './state'

/** How long the server keeps the seat of a member whose connection dropped (DefaultVoiceGrace, internal/ws/hub.go). */
export const SEAT_GRACE_MS = 30_000
/** Who sits in a Talk, with the time each of them came in: the same for as long as the server knows the stay. */
export type Stays = Readonly<Record<string, { readonly joined_at?: string }>>
type Rooms = Readonly<Record<string, Stays>>

/** What I knew when my connection dropped: `heard` is the last sign of the server before it, not the moment I noticed. */
export interface LostConnection {
  heard: Moment
  channelId: string
  rooms: Rooms
}

/** The members a restarted server does not list yet, with its last sign before it forgot them. */
export type Awaited = Readonly<Record<string, Moment>>

/**
 * The members of my Talk that the server forgot, or null when my seat is gone.
 * It forgot them only if it restarted while it would still have kept my seat: I
 * had one, its last sign is less than SEAT_GRACE_MS old, and it knows none of the
 * stays it told me before, in no Talk. A member it lists somewhere is back.
 */
export function forgottenMembers(me: string, lost: LostConnection, now: Rooms): string[] | null {
  const before = lost.rooms[lost.channelId] ?? {}
  if (!before[me]?.joined_at || msSince(lost.heard) >= SEAT_GRACE_MS) return null
  const listed = Object.entries(now).flatMap(([channelId, stays]) => Object.entries(stays).map(([id, stay]) => ({ channelId, id, stay })))
  if (listed.some(({ channelId, id, stay }) => stay.joined_at === lost.rooms[channelId]?.[id]?.joined_at)) return null
  const back = new Set(listed.map(({ id }) => id))
  return Object.keys(before).filter(id => id !== me && !back.has(id))
}

/**
 * My connection to the server dropped; `heard` is when it was last known to be there.
 * When it drops again before a list has come, the first time counts. Whoever is
 * awaited stays so until the next list decides: nothing I send now arrives.
 */
export function connectionLost(cs: VoiceState, heard: Moment) {
  clearTimeout(cs.awaitTimer)
  const channelId = cs.currentChannelId.value
  if (cs.lostConnection || !channelId) return
  // A copy of each Talk: news of a join may come before the list and would overwrite the stay I knew.
  const rooms = Object.fromEntries(Object.entries(cs.channelUsers.value).map(([id, stays]) => [id, { ...stays }]))
  cs.lostConnection = { heard, channelId, rooms }
}

/**
 * The first list after my connection came back (`rooms`, by Talk). If it has my
 * own stay, the server ran on and kept my seat: whoever is missing left. If not,
 * it restarted and I wait for those it forgot, or my seat is gone.
 */
export function readFirstList(cs: VoiceState, me: string | null, rooms: Rooms) {
  const lost = cs.lostConnection
  const earlier = cs.awaited.value
  stopAwaiting(cs)
  if (!lost || !me) return
  const mine = lost.rooms[lost.channelId]?.[me]?.joined_at
  if (mine && rooms[lost.channelId]?.[me]?.joined_at === mine) return
  const forgotten = forgottenMembers(me, lost, rooms)
  if (!forgotten) {
    cs.seatLost.value++
    return
  }
  const back = new Set(Object.values(rooms).flatMap(stays => Object.keys(stays)))
  const still = Object.entries(earlier).filter(([id]) => !back.has(id))
  cs.awaited.value = { ...Object.fromEntries(forgotten.map(id => [id, lost.heard])), ...Object.fromEntries(still) }
  endWaits(cs)
}

/**
 * Ends the wait for those whose seat the server would have given up by now, and
 * looks again when the next one is due. Asked with every pong as well: a timer
 * stands still while the device sleeps, and none runs after a drop until a list
 * comes, which may be one I cannot read.
 */
export function endWaits(cs: VoiceState) {
  clearTimeout(cs.awaitTimer)
  const waiting = Object.entries(cs.awaited.value).map(([id, heard]) => ({ id, heard, left: SEAT_GRACE_MS - msSince(heard) })).filter(({ left }) => left > 0)
  if (waiting.length < Object.keys(cs.awaited.value).length) cs.awaited.value = Object.fromEntries(waiting.map(({ id, heard }) => [id, heard]))
  if (waiting.length) cs.awaitTimer = setTimeout(() => endWaits(cs), Math.min(...waiting.map(({ left }) => left)))
}

const without = <T>(of: Readonly<Record<string, T>>, id: string): Readonly<Record<string, T>> => Object.fromEntries(Object.entries(of).filter(([key]) => key !== id))

/** The member is listed again, in whatever Talk: nothing to wait for. */
export function awaitedNoMore(cs: VoiceState, userId: string) {
  if (cs.awaited.value[userId]) cs.awaited.value = without(cs.awaited.value, userId)
}

/**
 * The server says that the member left. That may be told before the first list
 * after my connection came back, so it is no longer one of those the list could
 * have forgotten. My own stay remains: it is what tells a restart.
 */
export function memberDeparted(cs: VoiceState, channelId: string, userId: string, me: string | null) {
  if (cs.currentChannelId.value === channelId) awaitedNoMore(cs, userId)
  const lost = cs.lostConnection
  if (lost && userId !== me) lost.rooms = { ...lost.rooms, [channelId]: without(lost.rooms[channelId] ?? {}, userId) }
}

/** Nobody is awaited (any more): a list has decided, or I am in another Talk or in none. */
export function stopAwaiting(cs: VoiceState) {
  clearTimeout(cs.awaitTimer)
  cs.lostConnection = null
  if (Object.keys(cs.awaited.value).length) cs.awaited.value = {}
}
