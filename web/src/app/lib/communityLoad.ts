import { useBlocksStore } from '../../stores/blocks'
import type { useChatStore } from '../../stores/chat'

/** Reads what the signed-in member needs to see the community, all at once. */
export function loadCommunityData(chat: ReturnType<typeof useChatStore>): Promise<unknown> {
  return Promise.all([
    chat.fetchChannels(),
    chat.fetchMembers(),
    chat.fetchReadState(),
    chat.fetchNotificationSettings(),
    useBlocksStore().load()
  ])
}
