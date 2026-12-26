// Connects the app to its service worker's push: a click on a notification
// opens the message, and a device that had push on keeps it (shared/lib/pushKeep).
import { onBeforeUnmount, onMounted, watch } from 'vue'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { listenForOpenRequests } from '../../shared/lib/webPush'
import { forgetPushSession, keepPush } from '../../shared/lib/pushKeep'
import { navigate } from '../../shared/lib/router'
import { talkPath } from '../../shared/lib/routePaths'
import { openEvents } from '../../events/lib/eventsDialog'
import type { Message } from '../../types/domain'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A click on an event reminder while the app was closed opens /?event=<id>: show that event, then tidy the address. */
function openEventFromAddress() {
  const id = new URLSearchParams(window.location.search).get('event')?.toLowerCase()
  if (!id || !UUID.test(id)) return
  openEvents(id)
  window.history.replaceState(window.history.state, '', window.location.pathname)
}

export function usePushBridge() {
  const auth = useAuthStore()
  const chat = useChatStore()
  let stop: () => void = () => {}

  onMounted(() => {
    stop = listenForOpenRequests(
      request => {
        // goToMessage needs only where the message lives; a thread reply opens at its root.
        const target = { id: request.message_id, channel_id: request.channel_id, ...(request.parent_id ? { parent_id: request.parent_id } : {}) }
        chat.goToMessage(target as Message)
      },
      openEvents,
      request => {
        const ch = chat.allChannels.find(c => c.id === request.channel_id)
        navigate(ch ? talkPath(ch) : `/v/${request.channel_slug ?? request.channel_id}`)
      },
    )
    openEventFromAddress()
  })
  onBeforeUnmount(() => stop())

  // Whether this device receives push is asked once the account is known, and with every new session.
  let seen = auth.newSessions
  watch([() => auth.account, () => auth.newSessions], ([accountId, session], [previous]) => {
    const isNew = session !== seen
    seen = session
    if (accountId === undefined) return // not known yet, or the server cannot be reached: who is signed in stays as it was
    if (accountId === null) void forgetPushSession(previous ?? undefined)
    else void keepPush({ accountId, isNew, isCurrent: () => auth.user?.id === accountId && auth.newSessions === session })
  }, { immediate: true })
}
