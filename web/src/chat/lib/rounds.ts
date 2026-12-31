// "Who's in?" (a round): the limits the server enforces (internal/round), the
// times the form offers, and what the card shows. Pure functions; every moment
// is worked out in the member's own time zone and sent as an absolute time.
import type { ChatRound, RoundCreateRequest } from '../../types/rest'
import { fromLocalInputValue, toLocalInputValue } from './laterTimes'

export const ROUND_MAX_TEXT = 300
export const ROUND_MAX_NEEDED = 50
const ROUND_DEFAULT_NEEDED = 3

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** Below this a start counts as asked for now, and the reminder goes out this long before it. */
const SOON_MS = 15 * MINUTE
const MAX_DAYS_AHEAD = 7
const EVENING = '21:00'

/** The start: one of the offered ones, or a clock time ("19:30") that was picked with "Other time". */
export type RoundWhen = 'now' | 'in1h' | 'evening' | `${number}:${number}`

export interface RoundChoice {
  text: string
  when: RoundWhen
  needed: number
  talkId: string | null
}

/** What the form holds: the choice, and the day and time picked with "Other time" (null while one of the offered starts is chosen). */
export interface RoundDraft extends RoundChoice {
  custom: string | null
}

export const isPreset = (when: RoundWhen) => when === 'now' || when === 'in1h' || when === 'evening'

export function defaultChoice(): RoundChoice {
  return { text: '', when: 'now', needed: ROUND_DEFAULT_NEEDED, talkId: null }
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/

function isWhen(value: unknown): value is RoundWhen {
  return typeof value === 'string' && (value === 'now' || value === 'in1h' || value === 'evening' || CLOCK.test(value))
}

/** A stored choice, or null when it is none: storage can hold anything. */
export function readChoice(value: unknown): RoundChoice | null {
  if (typeof value !== 'object' || value === null) return null
  const { text, when, needed, talkId } = value as Record<string, unknown>
  if (typeof text !== 'string' || !text.trim() || !isWhen(when)) return null
  if (typeof needed !== 'number' || !Number.isInteger(needed) || needed !== clampNeeded(needed)) return null
  return { text, when, needed, talkId: typeof talkId === 'string' ? talkId : null }
}

export function clampNeeded(needed: number): number {
  return Math.max(1, Math.min(ROUND_MAX_NEEDED, needed))
}

/** The second turn of a clock time that the change to winter time brings round twice; else the moment itself. */
function secondTurn(first: Date): Date {
  const shift = new Date(first.getTime() + DAY).getTimezoneOffset() - first.getTimezoneOffset()
  const later = new Date(first.getTime() + shift * MINUTE)
  return toLocalInputValue(later) === toLocalInputValue(first) ? later : first
}

/** The turn of a clock time that is still to come at `from`. */
const comingTurn = (first: Date, from: number) => (first.getTime() > from ? first : secondTurn(first))

/** The moment the "Other time" field stands for, or null when its value names none. */
export function customStart(value: string, now: Date): Date | null {
  const first = fromLocalInputValue(value)
  // The field has no seconds: the minute that is running is still now.
  return first && comingTurn(first, now.getTime() - MINUTE)
}

/** The next time the member's clock shows `clock`: today, or tomorrow once it has passed. */
function nextAt(clock: string, now: Date): Date {
  const [hour, minute] = clock.split(':').map(Number) as [number, number]
  const on = (day: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, hour, minute, 0, 0)
  const today = comingTurn(on(0), now.getTime())
  return today.getTime() > now.getTime() ? today : on(1)
}

/** The moment a choice stands for, counted from now. */
export function startOf(when: RoundWhen, now: Date): Date {
  if (when === 'now') return new Date(now)
  if (when === 'in1h') return new Date(now.getTime() + HOUR)
  return nextAt(when === 'evening' ? EVENING : when, now)
}

/** The form for a choice; a clock time from last time comes back as its next turn. */
export function draftOf(choice: RoundChoice, now: Date): RoundDraft {
  return { ...choice, custom: isPreset(choice.when) ? null : toLocalInputValue(startOf(choice.when, now)) }
}

export type StartProblem = 'time' | 'skipped' | null

/** What is wrong with the value of the "Other time" field; `skipped` is a clock time that the change to summer time leaves out. */
export function customProblem(value: string, now: Date): StartProblem {
  if (!value) return 'time'
  const start = customStart(value, now)
  if (!start) return 'skipped'
  const ahead = start.getTime() - now.getTime()
  // The field has no seconds: the minute that is running is still now.
  return ahead > -MINUTE && ahead <= MAX_DAYS_AHEAD * DAY ? null : 'time'
}

/** The range the "Other time" field offers. */
export function customRange(now: Date): { min: string; max: string } {
  return { min: toLocalInputValue(now), max: toLocalInputValue(new Date(now.getTime() + MAX_DAYS_AHEAD * DAY)) }
}

/** The request for a choice that starts at `start`. */
export function roundRequest(choice: RoundChoice, start: Date): RoundCreateRequest {
  return { text: choice.text.trim(), start_time: start.toISOString(), needed: choice.needed, ...(choice.talkId ? { talk_id: choice.talkId } : {}) }
}

export type StartsIn = { unit: 'minute' | 'hour' | 'day'; count: number } | 'now' | 'started'

/** How long until the start, in the steps of the push about the same round (internal/push/round.go). */
export function startsIn(start: number, now: number): StartsIn {
  const minutes = Math.round((start - now) / MINUTE)
  if (minutes <= -5) return 'started'
  if (minutes <= 0) return 'now'
  if (minutes < 90 && minutes !== 60) return { unit: 'minute', count: minutes }
  if (minutes < 36 * 60) return { unit: 'hour', count: Math.round(minutes / 60) }
  return { unit: 'day', count: Math.round(minutes / (24 * 60)) }
}

/** What the card of a round is about at a moment. `unknown` is a state of a newer server: the card shows it without buttons. */
export type RoundPhase = 'open' | 'called_off' | 'too_few' | 'over' | 'unknown'

export interface RoundView {
  phase: RoundPhase
  /** It takes answers: open, and its end has not passed on this clock (the server says so within seconds). */
  takesAnswers: boolean
  /** Enough are in, counted anew each time. */
  enough: boolean
  missing: number
  /** The start is at most 15 minutes away or has passed: time to decide. */
  soon: boolean
  /** Calling it off (or deleting its message) tells those who are in: afterwards they came together already. */
  tellsOnEnd: boolean
}

const PHASES: readonly string[] = ['open', 'called_off', 'too_few', 'over']

export function roundView(round: ChatRound, askedAt: string, now: number): RoundView {
  const start = Date.parse(round.start_time)
  const phase = PHASES.includes(round.state) ? round.state as RoundPhase : 'unknown'
  const planned = start > Date.parse(askedAt) + SOON_MS
  return {
    phase,
    takesAnswers: phase === 'open' && now < Date.parse(round.closes_at),
    enough: round.in.length >= round.needed,
    missing: Math.max(0, round.needed - round.in.length),
    soon: now >= start - SOON_MS,
    tellsOnEnd: !planned || now < start
  }
}

/** How many of those who are in, and how many empty places, the row of pictures has room for. */
const MAX_PLACES = 8

export function places(inCount: number, needed: number): { shown: number; more: number; empty: number } {
  const shown = inCount > MAX_PLACES ? MAX_PLACES - 1 : inCount
  return { shown, more: inCount - shown, empty: Math.min(Math.max(0, needed - inCount), MAX_PLACES - shown) }
}
