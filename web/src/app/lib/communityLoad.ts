import { useBlocksStore } from '../../stores/blocks'
import type { useChatStore } from '../../stores/chat'
import { within } from '../../shared/lib/within'

/**
 * How long the start of the page waits for these answers. The realtime socket opens after them, and with it the way
 * back into a Talk: a request that stalls must not keep the page offline. An answer that comes later still counts.
 */
export const COMMUNITY_WAIT_MS = 10_000

/** Reads what the signed-in member needs to see the community, all at once. */
export function loadCommunityData(chat: ReturnType<typeof useChatStore>): Promise<unknown> {
  return within(Promise.all([
    chat.fetchChannels(),
    chat.fetchMembers(),
    chat.fetchReadState(),
    chat.fetchNotificationSettings(),
    useBlocksStore().load()
  ]), COMMUNITY_WAIT_MS, undefined)
}
