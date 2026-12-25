import { mediaUserId } from './bounds'

// The messages between a page and the server about the media group
// (doc/talk-lead.md, "Messages"; internal/ws/groupline/testdata/messages has an
// example of each). Byte strings are base64 and stay text here.

/** Which state a page holds. */
export interface Claim { run: string, number: number, proof: string }
export interface Add { user_id: string, package_id: string }

/** The group's part of a voice_join. */
export interface Enter { state: Claim | null, package: string }

export type PageMessage =
  | { type: 'media_proof', body: { state: Claim } }
  | { type: 'media_offer', body: { package: string } }
  | { type: 'media_commit', body: { base: Claim | null, next: string, commit?: string, welcome?: string, adds?: Add[], removes?: string[], renews?: string[] } }
  | { type: 'media_propose', body: { number: number, proposal: string } }
  | { type: 'media_complain', body: { number: number } }
  | { type: 'media_beat', body: { heartbeat: string } }

/** Where the group stands: its number, 0 when there is none, and who leads. */
interface Place { number: number, lead: string | null }
/** With `old_key` its member is not on the line, and the group still has its key. A `guest` came over a link. */
interface SeatInfo { user_id: string, status: 'here' | 'held' | 'gone', guest?: boolean, old_key?: boolean, package?: string, proposal?: string }

export interface ServerBodies {
  media_room: Place & { run: string, name?: string, seats: SeatInfo[] }
  media_seat: Place & SeatInfo
  media_lead: Place
  media_refused: Place & { next: string, reason: string }
  media_commit: Place & { by: string, base: number, name: string, commit?: string, welcome?: string, adds?: Add[], removes?: string[], renews?: string[] }
  media_proposal: { user_id: string, number: number, proposal: string }
  media_beat: { user_id: string, heartbeat: string }
  media_later: { wait_ms: number }
}
export type ServerMessage = { [T in keyof ServerBodies]: { type: T, body: ServerBodies[T] } }[keyof ServerBodies]

type Check = (value: unknown) => boolean

const text: Check = value => typeof value === 'string'
const base64: Check = value => typeof value === 'string' && fromBase64(value) !== null
const count: Check = value => Number.isSafeInteger(value) && (value as number) >= 0
const flag: Check = value => typeof value === 'boolean'
const user: Check = value => typeof value === 'string' && mediaUserId(value) === value
const nobodyOr = (check: Check): Check => value => value === null || check(value)
const maybe = (check: Check): Check => value => value === undefined || check(value)
const list = (check: Check): Check => value => Array.isArray(value) && value.every(check)
const fields = (checks: Record<string, Check>): Check => value =>
  !!value && typeof value === 'object' && Object.entries(checks).every(([name, check]) => check((value as Record<string, unknown>)[name]))

const place = { number: count, lead: nobodyOr(user) }
const seat = { user_id: user, status: (value: unknown) => value === 'here' || value === 'held' || value === 'gone', guest: maybe(flag), old_key: maybe(flag), package: maybe(text), proposal: maybe(text) }
const bodies: Record<keyof ServerBodies, Check> = {
  media_room: fields({ ...place, run: base64, name: maybe(text), seats: list(fields(seat)) }),
  media_seat: fields({ ...place, ...seat }),
  media_lead: fields(place),
  media_refused: fields({ ...place, next: text, reason: text }),
  media_commit: fields({
    ...place, by: user, base: count, name: text, commit: maybe(text), welcome: maybe(text),
    adds: maybe(list(fields({ user_id: user, package_id: text }))), removes: maybe(list(user)), renews: maybe(list(user)),
  }),
  media_proposal: fields({ user_id: user, number: count, proposal: text }),
  media_beat: fields({ user_id: user, heartbeat: text }),
  media_later: fields({ wait_ms: count }),
}

export function isLineMessage(type: string): type is keyof ServerBodies {
  return Object.hasOwn(bodies, type)
}

/** A message of the server, or null when it is none that this page can read. */
export function readServerMessage(type: string, body: unknown): ServerMessage | null {
  return isLineMessage(type) && bodies[type](body) ? { type, body } as ServerMessage : null
}

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/** The bytes of a base64 text, or null for a text that is none. */
export function fromBase64(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value), char => char.charCodeAt(0))
  } catch {
    return null
  }
}
