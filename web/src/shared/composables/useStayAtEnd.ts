// A list that is read at its end stays there while what it already shows grows:
// a voice message gets its text, a "Who's in?" gets enough people. It follows the
// end, but never so far that the beginning of what grew leaves the view: a long
// text is read from its start. Rows that are added are not this: whoever adds
// them decides where the list goes.
//
// It never moves a reader who scrolled up, a list under a finger or a pressed
// pointer, or one of which only a part is loaded.

import { onBeforeUnmount, onMounted, type Ref } from 'vue'

/** How far from the end still counts as the end (zoomed pages round). */
const END_SLACK_PX = 4
const HOLDS = ['pointerdown', 'touchstart'] as const
// A finger that starts to pan gets a pointercancel while it is still down: for touch only the touch events count.
const RELEASES = ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'blur'] as const

/** `rows` is the element whose children are the rows, where that is not the list itself. */
export function useStayAtEnd(list: Ref<HTMLElement | null>, partial: () => boolean = () => false, rows: Ref<HTMLElement | null> = list) {
  // As the reader left it. Only their own scrolling and ours change it: the browser
  // moves the list after it has measured, so the answer is still the one from before.
  let atEnd = true
  let held = false
  const heights = new WeakMap<Element, number>()
  let sizes: ResizeObserver | undefined
  let changed: MutationObserver | undefined
  let element: HTMLElement | null = null

  const look = () => { if (element) atEnd = element.scrollHeight - element.scrollTop - element.clientHeight <= END_SLACK_PX }
  const hold = () => { held = true }
  const release = (e: Event) => {
    if (e.type.startsWith('pointer') && (e as PointerEvent).pointerType === 'touch') return
    held = false
  }

  /** Towards the end, but not past the beginning of the highest row that grew. */
  function followEnd(box: HTMLElement, grown: Element[]) {
    const top = Math.min(...grown.map(row => row.getBoundingClientRect().top)) - box.getBoundingClientRect().top
    box.scrollTop += top >= 0 ? top : box.scrollHeight
  }

  function resized(entries: ResizeObserverEntry[]) {
    const grown: Element[] = []
    for (const { target } of entries) {
      const height = target.getBoundingClientRect().height
      const before = heights.get(target)
      heights.set(target, height)
      if (before !== undefined && height > before) grown.push(target)
    }
    if (!grown.length || !element || !atEnd || partial()) return
    // Left where it is, it is no longer at the end, and the next growth must not catch up with a jump.
    if (held) atEnd = false
    else followEnd(element, grown)
  }

  function follow(row: Node) {
    if (row instanceof Element) sizes?.observe(row)
  }

  onMounted(() => {
    element = list.value
    const content = rows.value
    if (!element || !content || typeof ResizeObserver === 'undefined') return
    sizes = new ResizeObserver(resized)
    for (const row of content.children) follow(row)
    changed = new MutationObserver(changes => {
      for (const change of changes) {
        change.addedNodes.forEach(follow)
        change.removedNodes.forEach(row => { if (row instanceof Element) sizes?.unobserve(row) })
      }
      // Rows came or went: whoever added them moves the list, or it is no longer at its end.
      if (element?.clientHeight) look()
    })
    changed.observe(content, { childList: true })
    element.addEventListener('scroll', look, { passive: true })
    for (const name of HOLDS) element.addEventListener(name, hold, { passive: true })
    for (const name of RELEASES) addEventListener(name, release)
  })

  onBeforeUnmount(() => {
    sizes?.disconnect()
    changed?.disconnect()
    element?.removeEventListener('scroll', look)
    for (const name of HOLDS) element?.removeEventListener(name, hold)
    for (const name of RELEASES) removeEventListener(name, release)
  })
}
