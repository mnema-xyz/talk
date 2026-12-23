import { mediaCall } from '../../../lib/media/api'
import { within } from '../../../shared/lib/within'
import { useToastStore } from '../../../stores/toast'
import { t } from '../../../i18n'

/** How long a join waits to hear whether this browser can seal. The download of that code has a shorter limit of its own. */
export const SEAL_WAIT_MS = 20_000

/**
 * A browser that cannot seal call media joins nothing; unsealed media is never
 * an option. Null when nothing needs asking, so the join does not wait a tick.
 */
export function sealingRefusal(): Promise<boolean> | null {
  const probe = mediaCall().canSeal?.()
  if (!probe) return null
  // The code that seals did not load (network, an old tab after a deploy), or nobody answers: not the browser's fault.
  const notLoaded = () => {
    useToastStore().error(t('voice.mediaLoadFailed'))
    return true
  }
  return within(probe, SEAL_WAIT_MS, null).then(able => {
    if (able === null) return notLoaded()
    if (!able) useToastStore().error(t('voice.mediaUnsupported'))
    return !able
  }, notLoaded)
}
