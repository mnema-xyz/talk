// "May Mnema Talk notify you?", asked once for everything: the browser's own
// question is the consent, and where this device can receive push the same yes
// turns push on. Used by the welcome flow and the hint above the messages.
import { computed, ref } from 'vue'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useToastStore } from '../../stores/toast'
import { pushOffered } from '../lib/notifyPreview'
import { keepPush, pushFailure, turnPushOn } from '../lib/pushKeep'
import { loadConfig, pushAvailability, pushOnThisDevice } from '../lib/webPush'
import { within } from '../lib/within'
import { t } from '../../i18n'

const CONFIG_LIMIT_MS = 10_000

export function useNotificationConsent() {
  const chat = useChatStore()
  const toasts = useToastStore()
  const auth = useAuthStore()
  const turningOn = ref(false)
  /** A yes also reaches this device while the app is closed. */
  const withPush = computed(() => pushOffered.value && pushAvailability() === 'ready')

  async function turnOn() {
    const accountId = auth.user?.id
    if (turningOn.value || !accountId) return
    const isSignedIn = () => auth.user?.id === accountId
    turningOn.value = true
    try {
      const config = await within(loadConfig(), CONFIG_LIMIT_MS, null)
      const result = config ? await turnPushOn(config, accountId, isSignedIn) : 'failed'
      if (!result) return
      if (result === 'enabled') toasts.success(t('push.enabledToast'))
      else if (result === 'denied') toasts.error(t('push.blockedToast'))
      else toasts.error(t(result === 'unavailable' ? 'push.unavailableToast' : 'push.enableFailed'))
    } catch (error) {
      toasts.error(pushFailure(error, t('push.enableFailed')))
    } finally {
      turningOn.value = false
    }
    // Not on after all: look again, so that the member is told and can try once more.
    if (!pushOnThisDevice.value && isSignedIn()) void keepPush({ accountId, isNew: false, isCurrent: isSignedIn })
  }

  /** Asks the browser (call from a click). Resolves with its answer; push is turned on behind it, so nobody waits for the push service. */
  async function ask() {
    const answer = await chat.requestNotificationPermission()
    if (answer === 'denied') toasts.error(t('notifications.denied'))
    else if (answer === 'granted' && withPush.value) void turnOn()
    else if (answer === 'granted') toasts.success(t('notifications.granted'))
    return answer
  }

  return { withPush, turningOn, ask, turnPushOn: turnOn }
}
