import { ref } from 'vue'
import { api } from './api'
import { decodePushConfig, type PushConfig } from '../../types/rest'

/**
 * Whether the in-page notification may show the message text. It follows the
 * member's "show message text" choice and the operator's PUSH_PREVIEWS, like
 * Web Push does. Until the answer is known the text stays hidden.
 */
export const notifyShowsText = ref(false)

/** Whether the operator has Web Push on: what the same answer says. False until it is known. */
export const pushOffered = ref(false)

// Counts every change of the setting, so an older answer never overwrites a newer one.
let generation = 0

type PushAnswer = Pick<PushConfig, 'enabled' | 'preview' | 'preview_allowed'>

function show(config: PushAnswer | null) {
  notifyShowsText.value = config?.preview === true && config.preview_allowed === true
  pushOffered.value = config?.enabled === true
}

export function applyPushConfig(config: PushAnswer) {
  generation++
  show(config)
}

/** Hides the text again, e.g. when the account signs out, until the next account's answer is known. */
export function resetNotifyPreview() {
  generation++
  show(null)
}

export async function loadNotifyPreview() {
  const mine = ++generation
  let config: PushConfig | null = null
  try {
    config = await api('/api/push/config', { decode: decodePushConfig })
  } catch { /* the text stays hidden, and push is not offered */ }
  if (mine === generation) show(config)
}
