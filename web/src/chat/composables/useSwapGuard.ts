// Buttons that take each other's place: where "stop" was there is "send", where
// "send" was there is the microphone. The rest of a double click, a held key, or
// a press made just when the clock ended the recording must not reach the button
// that is there now. For a moment none of them takes a press, and they look like it.
import { onBeforeUnmount, ref, watch } from 'vue'

/** Longer than a double click takes; a press that comes earlier was meant for the button before. */
export const SWAP_MS = 600

/**
 * `shown` names the buttons that are there; each change starts the moment anew,
 * and so does a press during it. `fresh`: they came just now, in the place of others.
 */
export function useSwapGuard(shown: () => string, fresh = false) {
  const ready = ref(true)
  let timer: ReturnType<typeof setTimeout> | undefined

  function hold() {
    ready.value = false
    clearTimeout(timer)
    timer = setTimeout(() => { ready.value = true }, SWAP_MS)
  }
  watch(shown, hold, { flush: 'sync' })
  if (fresh) hold()
  onBeforeUnmount(() => clearTimeout(timer))

  function onPress(e: Event) {
    if (ready.value || !(e.target instanceof Element) || !e.target.closest('button')) return
    e.preventDefault()
    e.stopImmediatePropagation()
    hold()
  }
  function onKey(e: KeyboardEvent) {
    if (e.key === 'Enter' || e.key === ' ') onPress(e)
  }

  return { ready, guards: { onPointerdownCapture: onPress, onClickCapture: onPress, onKeydownCapture: onKey } }
}

/** A key that is held down presses a button once, not the next one that gets the focus. */
export function ignoreHeldKey(e: KeyboardEvent) {
  if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault()
}
