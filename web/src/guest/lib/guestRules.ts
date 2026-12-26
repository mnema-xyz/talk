// Pure mapping between server answers, socket end reasons and guest end screens.
// Keeps every link failure neutral ("This link does not work") so wrong, closed,
// expired, paused and switched-off links tell nothing more than that.
import type { GuestCheckAnswer, GuestWaitAnswer } from '../../types/rest'
import { t } from './guestI18n'

export type GuestEndKind =
  | 'link'
  | 'full'
  | 'empty'
  | 'removed'
  | 'link_closed'
  | 'left'
  | 'time_over'
  | 'nobody_here'
  | 'over'
  | 'no_answer'

export type GuestScope = 'talk' | 'chat' | 'post'

/** Maps a check response to an end screen, or null when the person may proceed on the door. */
export function endKindFromCheck(answer: GuestCheckAnswer): GuestEndKind | null {
  if (!answer.valid) return 'link'
  if (answer.state === 'full') return 'full'
  if (answer.state === 'empty') return 'empty'
  return null
}

/** Maps a server error on POST /api/guest/enter to an end screen, or null for an inline door error. */
export function endKindFromEnterError(status: number, rawMessage: string): GuestEndKind | null {
  if (status === 404) return 'link'
  if (status === 409) {
    if (rawMessage === 'guest links are paused for now: try again later') return 'link'
    if (rawMessage === 'it is full right now') return 'full'
    if (rawMessage === 'nobody is in the Talk yet') return 'empty'
  }
  return null
}

/** Maps a guest_state.ended reason from GET /api/guest/ws to an end screen kind. */
export function endKindFromSocketReason(reason: string): GuestEndKind {
  switch (reason) {
    case 'removed':
    case 'link_closed':
    case 'left':
    case 'time_over':
    case 'nobody_here':
    case 'over':
      return reason
    default:
      return 'over'
  }
}

/** How a question at the door ended. */
export function endKindFromWait(state: Exclude<GuestWaitAnswer['state'], 'waiting'>): GuestEndKind {
  return state === 'closed' ? 'link_closed' : state
}

const USERNAME = /^[a-z0-9_.]{2,32}$/
const PASSWORD_MIN = 10

/** The guest's name as a username (letters without marks, a-z, 0-9, _ and .), or '' when nothing usable is left. */
export function proposedUsername(name: string): string {
  const plain = name.toLowerCase().replaceAll('\u00df', 'ss').normalize('NFD').replace(/\p{Mn}/gu, '')
  const cut = plain.replace(/[^a-z0-9_.]+/g, '_').replace(/\.{2,}/g, '.').slice(0, 32).replace(/^[._]+|[._]+$/g, '')
  return cut.length >= 2 ? cut : ''
}

/** What is wrong with a sign-up before the server is asked, or ''. The server takes capitals and spaces and changes them. */
export function signupProblem(username: string, password: string): string {
  const name = username.trim().toLowerCase().replaceAll(' ', '_')
  if (!name) return t('guest.member.errors.usernameRequired')
  if (!USERNAME.test(name) || /^\.|\.$|\.\./.test(name)) return t('guest.member.errors.usernameFormat')
  return [...password].length < PASSWORD_MIN ? t('guest.member.errors.passwordShort') : ''
}

/** True when the end screen offers a "Try again" primary button to re-check the link. */
export function canRetryEnd(kind: GuestEndKind): boolean {
  return kind === 'full' || kind === 'empty' || kind === 'no_answer'
}

/** True when the end screen offers a secondary "Open link again" button. */
export function canRejoinEnd(kind: GuestEndKind): boolean {
  return kind === 'left' || kind === 'time_over' || kind === 'nobody_here' || kind === 'over'
}
