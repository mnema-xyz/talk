// Rules for the members' side of a guest link. The server decides again on
// every request; this only decides what the page offers, and what it refuses
// to send.
import { isRecord } from '../../types/validation'
import type { GuestPauseRequest } from '../../types/rest'
import { startOfDay } from './time'

export const LINK_HOURS = [1, 4, 24] as const
export type LinkHours = (typeof LINK_HOURS)[number]
export type GuestScope = 'talk' | 'chat' | 'post'
export type GuestWho = 'create_invites' | 'manage_invites'

export type ShareFacts = {
  released: boolean
  enabled: boolean
  who: GuestWho
  scope: GuestScope
  type: string
  stage: boolean
  lobby: boolean
  view: boolean
  connect: boolean
  manageChannels: boolean
  createInvites: boolean
  manageInvites: boolean
  /** False when the place is hidden from @everyone. The channel payload does not say, so the button passes true and the server still refuses. */
  everyoneViews: boolean
  blocked: boolean
}

/** A member may offer a link for this place. */
export function mayShare(p: ShareFacts): boolean {
  if (!p.released || !p.enabled) return false
  if (p.blocked || p.stage || p.lobby) return false
  if (!placeMatches(p.scope, p.type)) return false
  if (!p.view) return false
  if (p.scope === 'talk' && !p.connect) return false
  if (!p.everyoneViews && !p.manageChannels) return false
  if (p.who === 'manage_invites') return p.manageInvites
  return p.createInvites || p.manageInvites
}

function placeMatches(scope: GuestScope, type: string): boolean {
  if (scope === 'talk') return type === 'voice'
  if (scope === 'chat') return type === 'text'
  return type === 'forum'
}

/** Life of a new link: 1, 4 or 24 hours, or nothing. */
export function linkHours(n: number): LinkHours | null {
  return n === 1 || n === 4 || n === 24 ? n : null
}

/** Guests at once: an integer from 1 to 10, or nothing. */
export function guestCap(n: number): number | null {
  if (!Number.isInteger(n) || n < 1 || n > 10) return null
  return n
}

/** Pause length: an integer from 1 to 24 hours, or nothing. */
export function pauseHours(n: number): number | null {
  if (!Number.isInteger(n) || n < 1 || n > 24) return null
  return n
}

/** The pause lengths the owner picks from. Each one is a legal pauseHours value. */
export const PAUSE_HOURS = [1, 6, 12, 24] as const

const DAY_MS = 86_400_000

/** Whether a moment falls today, tomorrow, or further, in the local calendar. */
export function clockDay(iso: string, now = new Date()): 'today' | 'tomorrow' | 'other' {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return 'other'
  const apart = Math.round((startOfDay(date) - startOfDay(now)) / DAY_MS)
  if (apart <= 0) return 'today'
  if (apart === 1) return 'tomorrow'
  return 'other'
}

/** Whole hours and minutes left until a moment. Never negative. */
export function remainingMinutes(iso: string, now = new Date()): { hours: number; minutes: number } {
  const end = new Date(iso).getTime()
  if (Number.isNaN(end)) return { hours: 0, minutes: 0 }
  const total = Math.max(0, Math.floor((end - now.getTime()) / 60_000))
  return { hours: Math.floor(total / 60), minutes: total % 60 }
}

export type LinkRequestInput = {
  channelId: string
  scope: GuestScope
  postId?: string | undefined
  hours: number
  guests: number
  ask: boolean
}

export type GuestLinkBody = {
  channel_id: string
  hours: LinkHours
  max_guests: number
  ask: boolean
  post_id?: string
}

/** The body of POST /api/guest-links, or null when the page must not send it. */
export function linkRequest(input: LinkRequestInput): GuestLinkBody | null {
  const hours = linkHours(input.hours)
  const cap = guestCap(input.guests)
  if (hours === null || cap === null || !input.channelId) return null
  const body: GuestLinkBody = { channel_id: input.channelId, hours, max_guests: cap, ask: input.ask }
  if (input.scope === 'post' && input.postId) body.post_id = input.postId
  return body
}

export type GuestPauseBody = GuestPauseRequest

/**
 * The body of PUT /api/admin/raid/guests, or null when the input is illegal:
 * active requires 1 to 24 hours; remove_guests is only legal together with active.
 */
export function pauseRequest(active: boolean, removeGuests: boolean, hours?: number): GuestPauseBody | null {
  if (!active) return removeGuests ? null : { active: false }
  const span = pauseHours(hours ?? 0)
  if (span === null) return null
  return { active: true, remove_guests: removeGuests, hours: span }
}

/** True while a pause is active and its end time has not passed yet. */
export function pauseActiveAt(pause: { active: boolean; until?: string | undefined } | null, nowMs: number): boolean {
  if (!pause?.active) return false
  if (!pause.until) return true
  const end = Date.parse(pause.until)
  return Number.isNaN(end) || end > nowMs
}

export function guestLinkUrl(code: string, origin: string): string {
  return `${origin.replace(/\/$/, '')}/j/${encodeURIComponent(code)}`
}

export type GuestMenuFacts = {
  linkOwner: boolean
  kick: boolean
  disconnect: boolean
  inTalk: boolean
  timeout: boolean
  ban: boolean
}

/** Menu entries for a guest. Remove does not depend on rank: a guest has none. */
export function guestMenuIds(r: GuestMenuFacts): string[] {
  const ids: string[] = []
  if (r.linkOwner || r.kick || (r.inTalk && r.disconnect)) ids.push('guest-remove')
  if (r.timeout) ids.push('guest-timeout')
  if (r.ban) ids.push('guest-ban')
  return ids
}

export type VoiceRow<T> = { key: string; heading: boolean; user: T | null }

/** Members, then a Guests heading, once the door is open. Shut, the list stays as it is. */
export function voiceRows<T extends { id: string; is_guest?: boolean }>(users: readonly T[], doorOpen: boolean): VoiceRow<T>[] {
  if (!doorOpen) return users.map(user => ({ key: user.id, heading: false, user }))
  const members = users.filter(user => !user.is_guest)
  const guests = users.filter(user => user.is_guest)
  const rows: VoiceRow<T>[] = members.map(user => ({ key: user.id, heading: false, user }))
  if (!guests.length) return rows
  rows.push({ key: 'guests-heading', heading: true, user: null })
  for (const user of guests) rows.push({ key: `guest:${user.id}`, heading: false, user })
  return rows
}

/** One visit in a chat or a forum post. `present` is false for visits in `left` (ended within 7 days). */
export type ChannelGuest = {
  id: string
  name: string
  channel_id: string
  link_id: string
  link_owner_id: string
  link_owner_name: string
  post_id?: string
  at: string
  present: boolean
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

export function isChannelGuest(value: unknown): value is ChannelGuest {
  if (!isRecord(value)) return false
  return text(value.id) !== null && text(value.name) !== null && text(value.channel_id) !== null
    && typeof value.link_id === 'string' && text(value.link_owner_id) !== null
    && text(value.link_owner_name) !== null && text(value.at) !== null
    && typeof value.present === 'boolean'
    && (value.post_id === undefined || typeof value.post_id === 'string')
}

function guestRecord(item: unknown, channelId: string, present: boolean): ChannelGuest | null {
  if (!isRecord(item)) return null
  const id = text(item.id)
  const name = text(item.name)
  const ownerId = text(item.link_owner_id)
  const ownerName = text(item.link_owner_name)
  const at = text(item.at)
  const channel = text(item.channel_id) ?? text(channelId)
  if (!id || !name || !ownerId || !ownerName || !at || !channel) return null
  const row: ChannelGuest = {
    id, name, at, present,
    channel_id: channel,
    link_id: typeof item.link_id === 'string' ? item.link_id : '',
    link_owner_id: ownerId,
    link_owner_name: ownerName
  }
  if (typeof item.post_id === 'string') row.post_id = item.post_id
  return isChannelGuest(row) ? row : null
}

function collectGuests(list: unknown, channelId: string, present: boolean): ChannelGuest[] {
  if (!Array.isArray(list)) return []
  return list.flatMap(item => {
    const row = guestRecord(item, channelId, present)
    return row ? [row] : []
  })
}

/** Reads `{ guests, left }` from GET /api/channels/{id}/guests, keeping active and past visits apart. */
export function channelGuests(body: unknown, channelId: string): ChannelGuest[] {
  const inside = isRecord(body) ? collectGuests(body.guests, channelId, true) : collectGuests(body, channelId, true)
  const left = isRecord(body) ? collectGuests(body.left, channelId, false) : []
  const byKey = new Map<string, ChannelGuest>()
  for (const row of left) byKey.set(`${row.id}|${row.at}`, row)
  for (const row of inside) byKey.set(`${row.id}|${row.at}`, row)
  return [...byKey.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
}

/** Reads `guest_arrived` (`{ channel_id, user, link_owner, post_id?, at }`). */
export function arrivalFrom(event: unknown, fallbackChannelId = ''): ChannelGuest | null {
  if (!isRecord(event) || !isRecord(event.user) || !isRecord(event.link_owner)) return null
  const channelId = text(event.channel_id) ?? fallbackChannelId
  return guestRecord({
    id: event.user.id,
    name: event.user.name,
    channel_id: channelId,
    link_owner_id: event.link_owner.id,
    link_owner_name: event.link_owner.name,
    link_id: event.link_id,
    post_id: event.post_id,
    at: event.at
  }, channelId, true)
}

function samePlace(row: ChannelGuest, channelId: string, postId?: string | undefined): boolean {
  if (row.channel_id !== channelId) return false
  return postId ? row.post_id === postId : !row.post_id
}

export function guestCount(visits: readonly ChannelGuest[], channelId: string, postId?: string | undefined): number {
  return visits.filter(row => row.present && samePlace(row, channelId, postId)).length
}

export function arrivalsBefore(visits: readonly ChannelGuest[], opts: { channelId: string; postId?: string | undefined; prevAt: string | null; at: string }): ChannelGuest[] {
  return visits.filter(row => {
    if (!samePlace(row, opts.channelId, opts.postId)) return false
    if (opts.prevAt === null) return row.at <= opts.at
    return row.at > opts.prevAt && row.at <= opts.at
  })
}

export function arrivalsAfter(visits: readonly ChannelGuest[], opts: { channelId: string; postId?: string | undefined; at: string }): ChannelGuest[] {
  return visits.filter(row => samePlace(row, opts.channelId, opts.postId) && row.at > opts.at)
}

/** Every current visit, for a place that has no messages yet. */
export function arrivalsAll(visits: readonly ChannelGuest[], channelId: string, postId?: string | undefined): ChannelGuest[] {
  return visits.filter(row => samePlace(row, channelId, postId))
}
