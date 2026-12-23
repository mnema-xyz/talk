import { computed } from 'vue'
import { useVoiceStore } from '../../stores/voice'
import { now, useServerClock } from '../../shared/lib/clock'
import { monotonicNow } from '../../lib/media/clock'
import { unreadableState, type UnreadableState } from '../lib/unreadable'

/** The time the call stamps its members with; the shared one-second tick only tells when to look again. */
export function useMediaNow() {
  return computed(() => (now.value, monotonicNow()))
}

/** What a tile says about its member: whether the call cannot hear them and how long that has lasted. */
export function useUnreadableMembers() {
  const voice = useVoiceStore()
  useServerClock(() => Object.keys(voice.unreadableSince).length > 0)
  const at = useMediaNow()
  return {
    stateOf: (userId: string): UnreadableState | null => unreadableState(voice.unreadableSince[userId], at.value),
  }
}
