import { computed } from 'vue'
import { coversOpened } from '../../shared/lib/covers'
import { membersOverlay, threadOverlay } from '../../shared/lib/sideColumns'
import { useCompactLayout } from '../../shared/composables/useCompactLayout'
import { useChatStore } from '../../stores/chat'

/**
 * A number that grows whenever something is opened over a composer: a dialog
 * over any; on a phone the channel drawer and the member list too, and over the
 * channel's composer a thread. On a narrow window the member list can lie over
 * the thread.
 */
export function useComposerCovers(inThread: () => boolean) {
  const chat = useChatStore()
  const { isCompact, navOpen } = useCompactLayout()
  return computed(() => {
    const thread = !inThread() && !!chat.activeThread && (isCompact.value || threadOverlay.value)
    const members = isCompact.value ? chat.showMemberList : membersOverlay.value && inThread()
    return [isCompact.value && navOpen.value, members, thread].filter(Boolean).length + coversOpened.value
  })
}
