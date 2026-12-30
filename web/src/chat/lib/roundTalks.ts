// The Talks a "Who's in?" can name: those in the member's own list that they
// may join. A lobby only opens other Talks, and the call of a conversation is
// for its members, so neither is offered (the server refuses them too).
import type { Channel } from '../../types/domain'
import { useChatStore } from '../../stores/chat'
import { usePermissionsStore } from '../../stores/permissions'

/** The call Talk of a conversation, which is as private as that. */
export function isCallTalk(id: string): boolean {
  return useChatStore().dms.some(dm => dm.call?.talk_id === id)
}

export function joinableTalks(): Channel[] {
  const permissions = usePermissionsStore()
  return useChatStore().allChannels.filter(c => c.type === 'voice' && !c.is_lobby && !isCallTalk(c.id) && permissions.canIn(c.id, 'connect'))
}

/** A Talk as this member's own list has it; the name goes out nowhere else, so without it there is none to show. */
export function talkInList(id: string | null | undefined): Channel | null {
  return (id && useChatStore().allChannels.find(c => c.id === id && c.type === 'voice')) || null
}
