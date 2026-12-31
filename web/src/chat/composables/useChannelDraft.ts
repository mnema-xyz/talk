import { ref, watch, type Ref } from 'vue'
import { pathDms } from '../../dm/lib/dm'
import { currentRoute, targetOf, type Route } from '../../shared/lib/router'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { channelDraftKey, type DraftReply } from '../lib/drafts'
import { useDraftSlot } from './useDraftSlot'

/**
 * A page shows its first channel until it knows what its address names (a
 * conversation comes last). What is typed until then is meant for the address:
 * it is neither that channel's draft nor sent there. Returns whether the open
 * channel is the one the address names; once it was, it stays so. `elsewhere`
 * runs when the page ends up in another place than the address first named (a
 * conversation that is gone, or that did not load in time).
 */
function useArrival(elsewhere: () => void) {
  const chat = useChatStore()
  const auth = useAuthStore()
  const asked = currentRoute.value
  // Only while the page loads is there no channel yet. Later the channel on screen may be ahead of the address (a click
  // while a forum still loads), and the address may never follow: that must not hold the member back.
  const arrived = ref(!!chat.activeChannel)

  /** Whether the open channel is the one this address names. An address that names none fits every channel. */
  function fits(route: Route) {
    if (route.view !== 'chat' && route.view !== 'voice' && route.view !== 'dm') return true
    const target = targetOf(route, { channels: chat.allChannels, dms: pathDms(chat.dms, auth.user?.id) })
    return !!target && 'channelId' in target && target.channelId === chat.activeChannel?.id
  }

  watch(() => !!chat.activeChannel && fits(currentRoute.value), there => {
    if (!there || arrived.value) return
    if (!fits(asked)) elsewhere()
    arrived.value = true
  }, { immediate: true, flush: 'sync' })
  return () => arrived.value
}

/**
 * The composer's text and reply target stay with their channel while another
 * one is open. Returns the slot of the open channel, null while the page is not
 * where its address leads: nothing may be sent then. `beside` is the chat next
 * to a Talk, which only opens on its own channel.
 */
export function useChannelDraft(beside: boolean, text: Ref<string>, reply: Ref<DraftReply | null>) {
  const chat = useChatStore()
  const arrived = beside ? () => true : useArrival(() => { text.value = '' })
  const slot = () => (chat.activeChannel && arrived() ? channelDraftKey(chat.activeChannel.id) : null)
  useDraftSlot(slot, text, reply)
  return slot
}
