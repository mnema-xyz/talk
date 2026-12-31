// The last "Who's in?" a member asked, so that the next one takes two taps. It
// stays on this device (a convenience, not a setting) and holds words of the
// member, so it is kept per account and goes when the drafts go (sign-out).
import { readChoice, type RoundChoice } from './rounds'

const KEY_PREFIX = 'mnema.round.v1:'

export function lastChoice(uid: string | undefined): RoundChoice | null {
  if (!uid) return null
  try {
    return readChoice(JSON.parse(localStorage.getItem(KEY_PREFIX + uid) ?? 'null'))
  } catch {
    return null // storage blocked, or something else wrote there
  }
}

export function rememberChoice(uid: string | undefined, choice: RoundChoice): void {
  if (!uid) return
  try {
    localStorage.setItem(KEY_PREFIX + uid, JSON.stringify(choice))
  } catch {
    // Storage may be full or blocked: the next round starts empty.
  }
}

/** Sign-out and account deletion: no account's words stay in this browser; when an account signs in, only its own do. */
export function forgetChoices(keep?: string): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(KEY_PREFIX) && key !== KEY_PREFIX + keep) localStorage.removeItem(key)
    }
  } catch {
    // Storage blocked: nothing was kept.
  }
}
