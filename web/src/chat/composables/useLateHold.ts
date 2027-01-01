import { onScopeDispose, ref, watch } from 'vue'

/** A field that waits only for a blink says nothing about it. */
export const HOLD_NOTICE_MS = 1000

/** Whether the composer has been unable to send for long enough to say so. */
export function useLateHold(held: () => boolean) {
  const late = ref(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  watch(held, is => {
    clearTimeout(timer)
    late.value = false
    if (is) timer = setTimeout(() => { late.value = true }, HOLD_NOTICE_MS)
  }, { immediate: true })
  onScopeDispose(() => clearTimeout(timer))
  return late
}
