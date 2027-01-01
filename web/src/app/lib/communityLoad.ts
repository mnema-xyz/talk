import { useBlocksStore } from '../../stores/blocks'
import { useSystemNoticesStore } from '../../stores/systemNotices'
import type { useChatStore } from '../../stores/chat'
import type { Channel } from '../../types/domain'
import { targetOf, type Route } from '../../shared/lib/router'
import { within } from '../../shared/lib/within'

/**
 * How long the start of the page waits for these answers. The realtime socket opens after them, and with it the way
 * back into a Talk: a request that stalls must not keep the page offline. An answer that comes later still counts.
 */
export const COMMUNITY_WAIT_MS = 10_000

/** Reads what the signed-in member needs to see the community, all at once. */
export function loadCommunityData(chat: ReturnType<typeof useChatStore>): Promise<unknown> {
  // Not waited for: it may have to ask first what the server can do, and nothing on the screen depends on it.
  void useSystemNoticesStore().load()
  return within(Promise.all([
    chat.fetchChannels(),
    chat.fetchMembers(),
    chat.fetchReadState(),
    chat.fetchNotificationSettings(),
    useBlocksStore().load()
  ]), COMMUNITY_WAIT_MS, undefined)
}

/** How long the start of the page waits for the conversation list when nothing asks for one of them. */
const CONVERSATIONS_WAIT_MS = 3000

/**
 * An address that names a conversation, or a channel that is none of the known ones, can only be opened with the list:
 * giving up early would call it gone and drop what the member typed for it.
 */
export function conversationWaitMs(route: Route, channels: Channel[]): number {
  const needed = route.view === 'dm' || (route.view === 'chat' && !targetOf(route, { channels, dms: [] }))
  return needed ? COMMUNITY_WAIT_MS : CONVERSATIONS_WAIT_MS
}
