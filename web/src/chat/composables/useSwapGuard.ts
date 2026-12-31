// Buttons that take each other's place: where "stop" was there is "send", where
// "send" was there is the microphone. The rest of a double click, a held key, or
// a press made just when the clock ended the recording must not reach the button
// that is there now. For a moment none of them takes a press, and they look like it.
// A press counts by when it was made, not by when the page got to it: a page that
// hung hands a press over late, after the moment is over. And by where it began:
// one that began too early, or on the
// button before, keeps them waiting until it is let go. A touch screen gives the
// click to whatever lies under the finger by then.
import { onBeforeUnmount, ref, watch } from 'vue'

/** Longer than a double click takes; a press that comes earlier was meant for the button before. */
export const SWAP_MS = 600
/** Ways a press ends. A page that loses the window may never hear of the release. */
const PRESS_ENDS = ['pointerup', 'pointercancel', 'blur'] as const

/**
 * `shown` names the buttons that are there; each change starts the moment anew,
 * and so does a press during it. `fresh`: they came just now, in the place of others.
 */
export function useSwapGuard(shown: () => string, fresh = false) {
  const ready = ref(true)
  let timer: ReturnType<typeof setTimeout> | undefined
  // A press on one of the buttons is still down.
  let down = false
  // When the moment last began, on the clock an event's timeStamp is read from.
  let since = -Infinity

  function hold() {
    ready.value = false
    since = performance.now()
    clearTimeout(timer)
    if (!down) timer = setTimeout(() => { ready.value = true }, SWAP_MS)
  }
  function pressBegins() {
    down = true
    for (const end of PRESS_ENDS) addEventListener(end, pressEnds)
  }
  function pressEnds() {
    down = false
    for (const end of PRESS_ENDS) removeEventListener(end, pressEnds)
    if (!ready.value) hold()
  }
  watch(shown, hold, { flush: 'sync' })
  if (fresh) hold()
  onBeforeUnmount(() => clearTimeout(timer))

  const early = (e: Event) => !ready.value || e.timeStamp - since < SWAP_MS
  const onButton = (e: Event) => e.target instanceof Element && e.target.closest('button') !== null
  function swallow(e: Event) {
    e.preventDefault()
    e.stopImmediatePropagation()
    hold()
  }
  function onPointerDown(e: PointerEvent) {
    if (!onButton(e)) return
    // Only the main button makes a click; the end of another one can get lost in the browser's own menu.
    if (e.button === 0) pressBegins()
    if (early(e)) swallow(e)
  }
  function onPress(e: Event) {
    if (!onButton(e)) return
    // A click or a key: no pointer is down any more, even if its end was never heard of.
    pressEnds()
    if (early(e)) swallow(e)
  }
  function onKey(e: KeyboardEvent) {
    if (e.key === 'Enter' || e.key === ' ') onPress(e)
  }

  return { ready, guards: { onPointerdownCapture: onPointerDown, onClickCapture: onPress, onKeydownCapture: onKey } }
}

/** A key that is held down presses a button once, not the next one that gets the focus. */
export function ignoreHeldKey(e: KeyboardEvent) {
  if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault()
}
