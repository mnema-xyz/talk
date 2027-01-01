import { onBeforeUnmount, ref, watch, type Ref } from 'vue'
import { pathDms } from '../../dm/lib/dm'
import { currentRoute, targetOf, type Route } from '../../shared/lib/router'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useToastStore } from '../../stores/toast'
import { t } from '../../i18n'
import { channelDraftKey, otherAccountSignedIn, type DraftReply } from '../lib/drafts'
import { useDraftSlot } from './useDraftSlot'

/**
 * A page shows its first channel until it knows what its address names (a
 * conversation comes last). What is typed until then is meant for the address:
 * it is neither that channel's draft nor sent there. Returns whether the open
 * channel is the one the address names; once it was, it stays so. `elsewhere`
 * runs when the page ends up in another place than the address first named (a
 * conversation that is gone, or that did not load in time), or under another
 * account than the one that typed it.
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
    // Nor does it go anywhere once another account signed in here: it would be uploaded and sent as theirs.
    if (!fits(asked) || otherAccountSignedIn(auth.user?.id)) elsewhere()
    arrived.value = true
  }, { immediate: true, flush: 'sync' })
  return () => arrived.value
}

/**
 * Whether another account signed in here, which this tab may not show yet: what
 * is sent now would be posted as theirs. Says so where it is the case.
 */
export function replacedSignIn(): boolean {
  if (!otherAccountSignedIn(useAuthStore().user?.id)) return false
  useToastStore().error(t('chat.signedOutHere'))
  return true
}

/** As much of the dropped words as a notice can show. */
const SHOWN_CHARS = 300

/**
 * What was typed or added while the page was opening goes nowhere when the page
 * ends up in another place, or leaves the chat before it got there. The member
 * is told, with the words, so that they can be written again. Never to another
 * account than the one that typed them.
 */
function useNotTaken(text: Ref<string>, takeFiles: () => File[]) {
  const auth = useAuthStore()
  const toasts = useToastStore()
  const owner = auth.user?.id
  return () => {
    const what = [text.value.trim(), ...takeFiles().map(f => f.name)].filter(Boolean).join('\n')
    if (!what || auth.user?.id !== owner) return
    toasts.error(t('chat.notTakenAlong'), { detail: what.length > SHOWN_CHARS ? `${what.slice(0, SHOWN_CHARS)}…` : what })
  }
}

/**
 * The composer's text and reply target stay with their channel while another
 * one is open. Returns the slot of the open channel, null while the page is not
 * where its address leads: nothing may be sent then. `beside` is the chat next
 * to a Talk, which only opens on its own channel.
 */
export function useChannelDraft(beside: boolean, text: Ref<string>, reply: Ref<DraftReply | null>, takeFiles: () => File[]) {
  const chat = useChatStore()
  const tellNotTaken = useNotTaken(text, takeFiles)
  const arrived = beside ? () => true : useArrival(() => { tellNotTaken(); text.value = '' })
  onBeforeUnmount(() => { if (!arrived()) tellNotTaken() })
  const slot = () => (chat.activeChannel && arrived() ? channelDraftKey(chat.activeChannel.id) : null)
  useDraftSlot(slot, text, reply)
  return slot
}
