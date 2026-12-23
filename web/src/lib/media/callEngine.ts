import { HANDSHAKE_MAX_BYTES, HANDSHAKE_MAX_CHARS, mediaUserId } from './bounds'
import { clock } from './clock'
import type { MediaGuard, FrameStats } from './guard'
import { MediaGroup, type MediaStep } from './group'
import type { WirePacer } from './pacer'
import type { MediaCall, MediaNotice } from './api'
import type { MediaVerification } from './verify'
import type { EpochKeys } from './frame'

// Nothing could be opened for this long while frames of a newer epoch keep
// arriving: the call is behind. A frame names its own epoch before it can be
// checked, so it takes this and the roster, never a frame alone.
const EVIDENCE_MS = 5000
// Frames of a publisher that arrive and open under no key (an unreadable
// publisher) are one stretch, which ends only when one of its frames opens or
// when none arrives for this long: a member who speaks now and then (the
// microphone is muted most of the time, Opus DTX sends nothing in a pause) is
// quiet for many seconds between two frames. See `unreadableSince`.
const UNREADABLE_GAP_MS = 30_000
// When the frames of the room's lowest id have arrived for this long without
// one of them opening, this member holds another group than that id: a commit
// that is only on its way arrives within a second or two.
const SPLIT_MS = 8000

export const work = new WeakMap<MediaCall, Promise<void>>()

/** Everything one browser call keeps: its group, roster, applied keys and listeners. */
export interface CallState {
  readonly guard: MediaGuard
  readonly pacer: WirePacer
  call: MediaCall | null
  group: MediaGroup | null
  channelId: string | null
  userId: string | null
  roster: string[]
  /** Members a restarted server does not list again yet (see MediaCall.roster). */
  awaited: string[]
  appliedEpoch: number | null
  appliedKey: EpochKeys | null
  generation: number
  opening: Promise<void>
  tail: Promise<void>
  readonly inbox: { from: string, wire: string }[]
  keyListener: (() => void) | null
  wireListener: ((channelId: string, wire: string) => void) | null
  lastOpenedAt: number
  // When each publisher was first seen on a newer epoch, and last.
  readonly newerFrom: Map<string, { first: number, last: number }>
  // When each publisher whose frames arrive and open under no key was first seen so, and last.
  readonly unreadable: Map<string, { since: number, last: number }>
  noticeListener: ((notice: MediaNotice) => void) | null
  verificationListener: ((verification: MediaVerification | null) => void) | null
  appliedCode: string | null
}

export function newCallState(guard: MediaGuard, pacer: WirePacer): CallState {
  return {
    guard, pacer, call: null, group: null, channelId: null, userId: null, roster: [], awaited: [],
    appliedEpoch: null, appliedKey: null, generation: 0,
    opening: Promise.resolve(), tail: Promise.resolve(), inbox: [],
    keyListener: null, wireListener: null, lastOpenedAt: clock.now(), newerFrom: new Map(), unreadable: new Map(),
    noticeListener: null, verificationListener: null, appliedCode: null
  }
}

function encodeWire(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0 || bytes.byteLength > HANDSHAKE_MAX_BYTES) return null
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  const text = btoa(binary)
  return text.length <= HANDSHAKE_MAX_CHARS ? text : null
}

export function decodeWire(value: string): Uint8Array | null {
  if (!value || value.length > HANDSHAKE_MAX_CHARS) return null
  try {
    const binary = atob(value)
    if (binary.length === 0 || binary.length > HANDSHAKE_MAX_BYTES) return null
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

function lowest(ids: readonly string[]): string | null {
  let best: string | null = null
  for (const id of ids) if (best === null || id < best) best = id
  return best
}

export function rosterIds(ids: readonly string[], self: string | null): string[] {
  const members = new Set<string>()
  if (self) members.add(self)
  for (const value of ids) {
    const id = mediaUserId(value)
    if (id) members.add(id)
  }
  return [...members]
}

function resetEvidence(s: CallState) {
  s.lastOpenedAt = clock.now()
  s.newerFrom.clear()
  s.unreadable.clear()
}

/**
 * Per publisher, since when (ms on the lifecycle clock) its frames have been
 * arriving without one of them opening. A member that is heard (a frame of it
 * opened), or that has sent nothing for UNREADABLE_GAP_MS, has no entry.
 * Read-only: the call writes it from the frame worker's counts (handleStats).
 */
export function unreadableSince(s: CallState): ReadonlyMap<string, number> {
  const now = clock.now()
  const out = new Map<string, number>()
  for (const [id, seen] of s.unreadable) {
    if (now - seen.last > UNREADABLE_GAP_MS) s.unreadable.delete(id)
    else out.set(id, seen.since)
  }
  return out
}

/** Frames of `sender` opened: it is heard. Frames that did not: the stretch goes on, or starts. */
function noteUnreadable(s: CallState, sender: string, stats: FrameStats, now: number) {
  if (stats.opened > 0) {
    s.unreadable.delete(sender)
    return
  }
  if (stats.unreadable === 0) return
  const before = s.unreadable.get(sender)
  s.unreadable.set(sender, { since: before && now - before.last <= UNREADABLE_GAP_MS ? before.since : now, last: now })
}

export function track(s: CallState, pending: Promise<void>) {
  const next = s.tail.then(() => pending)
  s.tail = next.then(() => undefined, () => undefined)
  if (s.call) work.set(s.call, s.tail)
}

function verify(s: CallState, verification: MediaVerification | null) {
  const code = verification ? `${verification.epoch}:${verification.code}` : null
  if (code === s.appliedCode) return
  s.appliedCode = code
  s.verificationListener?.(verification)
}

async function recover(s: CallState, current: number): Promise<void> {
  await s.opening
  const live = s.group
  if (current !== s.generation || !live) return
  const step = await live.recover(s.roster)
  if (current === s.generation) emit(s, step)
}

/** Counts, per publisher, how long frames of a newer epoch have been arriving. */
function noteNewerEpochs(s: CallState, senders: Record<string, FrameStats>, live: MediaGroup, now: number) {
  for (const [sender, stats] of Object.entries(senders)) {
    if (stats.opened > 0) {
      s.lastOpenedAt = now
      live.opened()
    }
    noteUnreadable(s, sender, stats, now)
    if (stats.newer > 0 && stats.epoch > (s.appliedEpoch ?? -1)) {
      const before = s.newerFrom.get(sender)
      // A gap longer than the window starts the count again.
      s.newerFrom.set(sender, { first: before && now - before.last <= EVIDENCE_MS ? before.first : now, last: now })
    }
  }
}

/** The member whose group everyone ends up in: the lowest id the server lists, which may be this member. */
function lead(s: CallState): string | null {
  return lowest([...s.roster, s.userId as string])
}

/** Frames of `id`, a listed member, have kept arriving for SPLIT_MS, and none opened. */
function staysUnread(s: CallState, id: string, now: number): boolean {
  const seen = s.unreadable.get(id)
  if (!seen || !s.roster.includes(id)) return false
  return seen.last - seen.since >= SPLIT_MS && now - seen.last <= UNREADABLE_GAP_MS
}

/**
 * Since when the Talk has been split, by what this member hears; null when it is not. Everyone ends up in the group of
 * the room's lowest id, so its frames are the ones that count: when they do not
 * open, this member is in another group. Frames of anyone else say nothing here:
 * whoever cannot be opened may be the one who is elsewhere, and a member that
 * sends garbage must not move the others. Only the lowest id itself goes by them:
 * it stays where it is and shows the others that it holds a group.
 */
function splitSince(s: CallState, now: number): number | null {
  const id = lead(s)
  if (id === null || s.appliedEpoch === null) return null
  const from = (id === s.userId ? s.roster : [id]).find(other => staysUnread(s, other, now))
  return from === undefined ? null : s.unreadable.get(from)?.since ?? null
}

async function mend(s: CallState, current: number, step: Promise<MediaStep>): Promise<void> {
  const done = await step
  if (current === s.generation) emit(s, done)
}

function hasCommitterEvidence(committer: string | null, userId: string | null, fresh: string[]): boolean {
  if (!committer || committer === userId) return false
  return fresh.includes(committer)
}

function hasRecoveryConsensus(fresh: string[], committer: string | null, userId: string | null): boolean {
  if (fresh.length >= 2) return true
  return hasCommitterEvidence(committer, userId, fresh)
}

export function handleStats(s: CallState, senders: Record<string, FrameStats>) {
  const live = s.group
  if (!live) return
  if (Object.values(senders).some(stats => stats.legacy > 0)) s.noticeListener?.('outdated')
  const now = clock.now()
  noteNewerEpochs(s, senders, live, now)
  if (live.hearsNot(unreadableSince(s).has(lead(s) ?? ''))) track(s, mend(s, s.generation, live.confirmed()))
  // The group limits how often it acts on this (groupSplit.ts), however long it lasts.
  const since = splitSince(s, now)
  if (since !== null) track(s, mend(s, s.generation, live.apart(since)))
  if (now - s.lastOpenedAt < EVIDENCE_MS) return
  // Sustained: seen for the whole window and still seen within it.
  const fresh = [...s.newerFrom].filter(([, seen]) => now - seen.last <= EVIDENCE_MS && now - seen.first >= EVIDENCE_MS).map(([id]) => id)
  // Two publishers agree, or the one who commits does.
  const committer = lead(s)
  if (!hasRecoveryConsensus(fresh, committer, s.userId)) return
  // The group's own limit decides how often this may act.
  track(s, recover(s, s.generation))
}

function pushPacedWires(s: CallState, wires: readonly Uint8Array[]) {
  const channel = s.channelId as string
  for (const wire of wires) {
    const text = encodeWire(wire)
    if (text) s.pacer.push(text, () => s.wireListener?.(channel, text))
  }
}

function applyStepKey(s: CallState, step: MediaStep & { key: EpochKeys; epoch: number }) {
  if (step.epoch !== s.appliedEpoch || step.key !== s.appliedKey) {
    const replace = s.appliedEpoch === null || step.epoch <= s.appliedEpoch
    // Whose frames did not open in the group before says nothing about this one.
    if (replace) s.unreadable.clear()
    s.appliedEpoch = step.epoch
    s.appliedKey = step.key
    s.guard.setKey(step.epoch, step.key, replace, step.soft === true)
    s.keyListener?.()
  }
  verify(s, step.verification ?? null)
}

function clearStepKeys(s: CallState) {
  // Without a group (regrouping, or waiting to be let in again) the worker
  // keeps the last keys: it goes on opening with them, and sealing for a
  // short while, until the next group's key arrives as a new group.
  if (s.appliedEpoch !== null) s.guard.staleKeys()
  s.appliedEpoch = null
  s.appliedKey = null
  verify(s, null)
}

function emit(s: CallState, step: MediaStep) {
  // A group exists only for a valid channel, and steps are dropped once the call moved on.
  pushPacedWires(s, step.wires)
  if (step.key && step.epoch !== null) {
    applyStepKey(s, step as MediaStep & { key: EpochKeys; epoch: number })
    return
  }
  clearStepKeys(s)
}

async function drainInbox(s: CallState, live: MediaGroup, current: number): Promise<boolean> {
  // A step that finishes after the call moved on belongs to the old call.
  while (s.inbox.length && current === s.generation) {
    const item = s.inbox.shift()
    if (!item) break
    const raw = decodeWire(item.wire)
    if (!raw) continue
    const step = await live.receive(item.from, raw, true)
    if (current !== s.generation) return false
    emit(s, step)
  }
  return current === s.generation
}

export async function flush(s: CallState, current: number, resend = false): Promise<void> {
  await s.opening
  const live = s.group
  if (current !== s.generation || !live) return
  if (!(await drainInbox(s, live, current))) return
  const step = await live.sync(s.roster, resend, s.awaited)
  if (current === s.generation) emit(s, step)
}

/** Forgets the call's channel, keys and pending wires, ready for another channel or none. */
function clearCall(s: CallState) {
  s.appliedEpoch = null
  s.appliedKey = null
  s.inbox.length = 0
  resetEvidence(s)
  s.guard.reset()
  s.pacer.clear()
  verify(s, null)
}

export function startCall(s: CallState, nextChannel: string, nextUser: string) {
  const previous = s.group
  const channel = mediaUserId(nextChannel)
  const user = mediaUserId(nextUser)
  s.generation += 1
  const current = s.generation
  s.channelId = channel
  s.userId = user
  s.roster = user ? [user] : []
  s.awaited = []
  clearCall(s)
  s.group = null
  if (previous) track(s, previous.close())
  if (!channel || !user) return
  s.opening = MediaGroup.open(user, channel).then(opened => {
    if (current !== s.generation) {
      void opened?.close()
      return
    }
    opened?.onNotice(notice => s.noticeListener?.(notice))
    opened?.onStep((step) => { if (current === s.generation) emit(s, step) })
    s.group = opened
  })
  track(s, flush(s, current))
}

export function stopCall(s: CallState) {
  s.generation += 1
  const closing = s.group
  s.group = null
  s.channelId = null
  s.userId = null
  s.roster = []
  s.awaited = []
  clearCall(s)
  track(s, closing ? closing.close() : Promise.resolve())
}
