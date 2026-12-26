// The "enable notifications" hint above the message list and the
// per-channel notification level menu entries.
import { computed, onMounted } from 'vue'
import { notifyMenuItems } from './useMuteMenu'
import { useChatStore } from '../../stores/chat'
import { useAuthStore } from '../../stores/auth'
import { pushMissing, savePushChoice } from '../../shared/lib/pushKeep'
import { useOnboardingStore } from '../../stores/onboarding'
import { NOTIFICATION_HINT_TIP } from '../lib/onboardingTips'
import { useNotificationConsent } from '../../shared/composables/useNotificationConsent'

export function useNotificationHint(isPanel: () => boolean) {
  const chatStore = useChatStore()
  const auth = useAuthStore()
  const consent = useNotificationConsent()
  const onboarding = useOnboardingStore()
  onMounted(() => { void onboarding.ensureLoaded() })

  // The desktop client's system may not have been asked yet (macOS asks on the first toast or on the click below).
  void chatStore.refreshNotificationPermission()

  // Dismissed on the server with the member's other tips; nothing shows before it is known.
  const asks = computed(() => chatStore.notificationPermission === 'default' && !!onboarding.state && !onboarding.state.dismissed_tips.includes(NOTIFICATION_HINT_TIP))
  // The other occasion for the hint: notifications are allowed, but this device does not get them while the app is closed.
  const showNotifHint = computed(() => !isPanel() && !onboarding.welcomeOpen && (asks.value || pushMissing.value))

  // A "not now" about push concerns this device, so it is kept here and not on the account.
  async function dismissNotifHint() {
    if (asks.value) await onboarding.dismiss(NOTIFICATION_HINT_TIP)
    else if (auth.user) savePushChoice(auth.user.id, 'off')
  }

  // What the hint promises: with push also while the app is closed.
  const notifHintBody = computed(() => {
    if (!asks.value) return 'notifications.pushMissing'
    return consent.withPush.value ? 'notifications.hintBodyPush' : 'notifications.hintBody'
  })

  // Asked on a click, never on page load.
  async function enableNotifications() {
    if (!asks.value) return consent.turnPushOn()
    const result = await consent.ask()
    if (result !== 'default') await onboarding.dismiss(NOTIFICATION_HINT_TIP)
  }

  // Menu rows for the channel's notification level and mutes.
  const notificationMenuItems = (channelId: string) => notifyMenuItems({ kind: 'channel', id: channelId })

  return { showNotifHint, notifHintBody, notifHintBusy: consent.turningOn, dismissNotifHint, enableNotifications, notificationMenuItems }
}
