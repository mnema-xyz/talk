// A list that is read at its end stays there while what it already shows grows:
// a voice message gets its text, a "Who's in?" gets enough people. Rows that are
// added are not this: whoever adds them decides where the list goes.
//
// It never moves a reader who scrolled up, a list under a finger or a pressed
// pointer, or one of which only a part is loaded.

import { onBeforeUnmount, onMounted, type Ref } from 'vue'

/** How far from the end still counts as the end (zoomed pages round). */
const END_SLACK_PX = 4
const HOLDS = ['pointerdown', 'touchstart'] as const
const RELEASES = ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'blur'] as const

export function useStayAtEnd(list: Ref<HTMLElement | null>, partial: () => boolean = () => false) {
  // As the reader left it. Only their own scrolling and ours change it: the browser
  // moves the list after it has measured, so the answer is still the one from before.
  let atEnd = true
  let held = false
  const heights = new WeakMap<Element, number>()
  let sizes: ResizeObserver | undefined
  let rows: MutationObserver | undefined
  let element: HTMLElement | null = null

  const look = () => { if (element) atEnd = element.scrollHeight - element.scrollTop - element.clientHeight <= END_SLACK_PX }
  const hold = () => { held = true }
  const release = () => { held = false }

  function resized(entries: ResizeObserverEntry[]) {
    let grew = false
    for (const { target } of entries) {
      const height = target.getBoundingClientRect().height
      const before = heights.get(target)
      heights.set(target, height)
      if (before !== undefined && height > before) grew = true
    }
    if (!grew || !element || !atEnd || partial()) return
    // Left where it is, it is no longer at the end, and the next growth must not catch up with a jump.
    if (held) atEnd = false
    else element.scrollTop = element.scrollHeight
  }

  function follow(row: Node) {
    if (row instanceof Element) sizes?.observe(row)
  }

  onMounted(() => {
    element = list.value
    if (!element || typeof ResizeObserver === 'undefined') return
    sizes = new ResizeObserver(resized)
    for (const row of element.children) follow(row)
    rows = new MutationObserver(changes => {
      for (const change of changes) {
        change.addedNodes.forEach(follow)
        change.removedNodes.forEach(row => { if (row instanceof Element) sizes?.unobserve(row) })
      }
      // A list too short to scroll is at its end, whatever was read before it.
      if (element && element.scrollHeight <= element.clientHeight) atEnd = true
    })
    rows.observe(element, { childList: true })
    element.addEventListener('scroll', look, { passive: true })
    for (const name of HOLDS) element.addEventListener(name, hold, { passive: true })
    for (const name of RELEASES) addEventListener(name, release)
  })

  onBeforeUnmount(() => {
    sizes?.disconnect()
    rows?.disconnect()
    element?.removeEventListener('scroll', look)
    for (const name of HOLDS) element?.removeEventListener(name, hold)
    for (const name of RELEASES) removeEventListener(name, release)
  })
}
