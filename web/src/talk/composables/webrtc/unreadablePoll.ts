import { watch } from 'vue'
import { mediaCall } from '../../../lib/media/api'
import { visibleInterval } from '../../../shared/lib/pageVisibility'
import type { Cx } from './state'

// How often the call is asked which members it cannot hear (the tile and the notice judge the time themselves).
const POLL_MS = 1000

/** While in a Talk, copies the call's unreadable members into the voice store; out of the Talk the store holds none. */
export function installUnreadablePoll({ voice }: Cx) {
  watch(() => voice.currentChannelId, (channelId, _before, onCleanup) => {
    if (!channelId) {
      voice.setUnreadableSince({})
      return
    }
    const read = () => voice.setUnreadableSince(Object.fromEntries(mediaCall().unreadableSince?.() ?? []))
    onCleanup(visibleInterval(read, POLL_MS, { catchUp: false }))
  }, { immediate: true })
}
