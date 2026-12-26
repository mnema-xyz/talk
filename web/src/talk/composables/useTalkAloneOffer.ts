import { computed, nextTick, watch } from 'vue'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { usePermissionsStore } from '../../stores/permissions'
import { useTalkNoticesStore } from '../../stores/talkNotices'
import { useVoiceStore } from '../../stores/voice'

/**
 * Offers the bell of a Talk to whoever leaves it without anybody else having
 * been there. Lives in the app shell: leaving closes the Talk view, and every
 * component inside it with it. show is called when the member was looking at
 * the Talk they left, so that the offer can put it back on screen. Does nothing
 * while `talks.notice` is shut or for Talks without a bell.
 */
export function useTalkAloneOffer(show: (channelId: string) => void) {
  const auth = useAuthStore()
  const chat = useChatStore()
  const notices = useTalkNoticesStore()
  const permissions = usePermissionsStore()
  const voice = useVoiceStore()

  let stay: { channelId: string, alone: boolean } | null = null

  const hasCompany = computed(() => {
    const id = voice.currentChannelId
    return !!id && Object.values(voice.channelUsers[id] ?? {}).some(user => user.id !== auth.user?.id)
  })

  const offers = (channelId: string) =>
    notices.canBellChannel(chat.allChannels.find(c => c.id === channelId)) && permissions.canIn(channelId, 'connect')

  // Synchronous: leaving clears the channel first and switches the view afterwards.
  watch(() => voice.currentChannelId, id => {
    const left = stay
    stay = id ? { channelId: id, alone: !hasCompany.value } : null
    if (id) {
      notices.dismissOffer()
      if (offers(id)) void notices.load().catch(() => {})
      return
    }
    if (!left?.alone || !offers(left.channelId)) return
    const wasOnScreen = voice.activeView === 'voice'
    notices.offerFor(left.channelId)
    // Asked a tick later: a call the server ended takes its offer back at once.
    if (wasOnScreen) void nextTick(() => { if (notices.offerChannelId === left.channelId) show(left.channelId) })
  }, { immediate: true, flush: 'sync' })

  watch(hasCompany, company => { if (company && stay) stay.alone = false })

  // Going somewhere else is an answer too.
  watch(() => chat.activeChannel?.id, id => {
    if (notices.offerChannelId && id !== notices.offerChannelId) notices.dismissOffer()
  })
}
