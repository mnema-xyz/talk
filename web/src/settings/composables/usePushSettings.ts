// State and actions of the push section in the App dialog: whether this
// device receives push, the member's other devices, the test button and the
// preview choice.
import { computed, onMounted, ref } from 'vue'
import {
  loadConfig, loadDevices, pushAvailability, refreshPushState, removeDevice, sendTestPush, setPreview, thisDevice,
} from '../../shared/lib/webPush'
import { pushFailure, savePushChoice, turnPushOn } from '../../shared/lib/pushKeep'
import { useAuthStore } from '../../stores/auth'
import type { PushConfig, PushSubscription } from '../../types/rest'
import { useToastStore } from '../../stores/toast'
import { applyPushConfig } from '../../shared/lib/notifyPreview'
import { t } from '../../i18n'

// The permission is a browser property Vue cannot observe: read again after each load.
const isDenied = () => typeof Notification !== 'undefined' && Notification.permission === 'denied'

async function refreshDeviceState() {
  try {
    await refreshPushState()
  } catch {
    // The device state is advisory; the section already shows what it could read.
  }
}

/** Runs one action at a time with a busy flag and a toast for a failure. */
function useActions() {
  const toasts = useToastStore()
  const busy = ref(false)
  /** Resolves to whether the action went through. */
  async function act(work: () => Promise<void>, failure: string): Promise<boolean> {
    busy.value = true
    try {
      await work()
      return true
    } catch (error) {
      toasts.error(pushFailure(error, failure))
      return false
    } finally {
      busy.value = false
    }
  }
  return { busy, act }
}

export function usePushSettings() {
  const toasts = useToastStore()
  const auth = useAuthStore()
  const availability = pushAvailability()
  const config = ref<PushConfig | null>(null)
  const devices = ref<PushSubscription[]>([])
  const mine = ref<PushSubscription | null>(null)
  const loading = ref(true)
  const { busy, act } = useActions()
  const failed = ref(false)
  const blocked = ref(isDenied())
  const enabledByOperator = computed(() => config.value?.enabled === true)

  /** Reads config and devices. Only the first load blanks the section; later ones refresh in place so focus survives. */
  async function load(silent = false) {
    if (!silent) loading.value = true
    failed.value = false
    try {
      config.value = await loadConfig()
      applyPushConfig(config.value)
      if (config.value.enabled) {
        devices.value = await loadDevices()
        mine.value = availability === 'ready' ? await thisDevice(devices.value) : null
      }
    } catch {
      failed.value = true
    } finally {
      loading.value = false
    }
    blocked.value = isDenied()
    await refreshDeviceState()
  }

  const refresh = () => load(true)

  const enable = () => act(async () => {
    const accountId = auth.user?.id
    if (!config.value || !accountId) return
    const result = await turnPushOn(config.value, accountId, () => auth.user?.id === accountId)
    if (!result) return
    if (result === 'denied') toasts.error(t('push.blockedToast'))
    else if (result === 'unavailable') toasts.error(t('push.unavailableToast'))
    else toasts.success(t('push.enabledToast'))
    await refresh()
  }, t('push.enableFailed'))

  const remove = (device: PushSubscription) => act(async () => {
    // First of all, so that push cannot come back by itself even when the rest fails.
    if (device.id === mine.value?.id && auth.user) savePushChoice(auth.user.id, 'off')
    await removeDevice(device)
    await refresh()
  }, t('push.removeFailed'))

  const test = () => act(async () => {
    const result = await sendTestPush()
    if (result.delivered > 0) toasts.success(t('push.testSent'))
    else toasts.error(t('push.testFailed'))
    await refresh()
  }, t('push.testFailed'))

  const setText = (on: boolean) => act(async () => {
    await setPreview(on)
    if (config.value) {
      config.value = { ...config.value, preview: on }
      applyPushConfig(config.value)
    }
  }, t('push.previewFailed'))

  onMounted(() => load())

  return { availability, config, devices, mine, loading, busy, failed, blocked, enabledByOperator, load, enable, remove, test, setText }
}
