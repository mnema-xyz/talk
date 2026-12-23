import { clock } from '../../lib/media/clock'
import type { VoiceState } from './state'

/** What a member did about someone they cannot hear. */
export interface UnreadableHandling {
  /** They closed the notice: quiet for this member until they were heard again. */
  closed: boolean
  /** They joined again and it did not help: no second invitation for this member. */
  tried: boolean
  /** Last time the member was reported or marked (ms on the media clock). */
  at: number
}

/** A member who stays out of the report this long has been heard again: what was done about them is forgotten. */
export const HEARD_AGAIN_MS = 15_000

/** The members whose frames arrive but do not open, as the call reports them (a whole new picture each time). */
export function setUnreadableSince(cs: VoiceState, since: Record<string, number>) {
  const before = cs.unreadableSince.value
  const same = Object.keys(since).length === Object.keys(before).length && Object.entries(since).every(([id, at]) => before[id] === at)
  if (!same) cs.unreadableSince.value = { ...since }
  const now = clock.now()
  const handled = { ...cs.unreadableHandled.value }
  let changed = false
  for (const [id, entry] of Object.entries(handled)) {
    if (id in since) {
      if (entry.at !== now) { handled[id] = { ...entry, at: now }; changed = true }
    } else if (now - entry.at > HEARD_AGAIN_MS) {
      delete handled[id]
      changed = true
    }
  }
  if (changed) cs.unreadableHandled.value = handled
}

/** Remembers what the member did about these members (see UnreadableHandling). */
export function handleUnreadable(cs: VoiceState, ids: string[], what: Partial<Pick<UnreadableHandling, 'closed' | 'tried'>>) {
  const now = clock.now()
  const handled = { ...cs.unreadableHandled.value }
  for (const id of ids) handled[id] = { closed: false, tried: false, ...handled[id], ...what, at: now }
  cs.unreadableHandled.value = handled
}
