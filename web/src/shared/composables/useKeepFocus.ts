// What has the focus sometimes goes away by itself (a button that did its job,
// a file that was removed). The browser then puts the focus on the page, and a
// keyboard user starts over at the top. This keeps it at `root`, which needs
// tabindex="-1".

import { nextTick, watch, type Ref } from 'vue'

/** `shape` changes whenever elements inside `root` may come or go. */
export function useKeepFocus(root: Ref<HTMLElement | null>, shape: () => unknown) {
  // Runs before the page is updated, while the old elements are still there.
  watch(shape, () => {
    const element = root.value
    if (!element?.contains(document.activeElement)) return
    void nextTick(() => {
      const now = document.activeElement
      if (element.isConnected && (!now || now === document.body)) element.focus()
    })
  })
}
