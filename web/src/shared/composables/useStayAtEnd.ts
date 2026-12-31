// A list that is read at its end stays there while what it already shows grows:
// a voice message gets its text, a "Who's in?" gets enough people. It follows the
// end, but never so far that the beginning of what grew leaves the view: a long
// text is read from its start. In a row that already begins above the view it is
// the place where it grew that stays in view. Rows that are added are not this: whoever adds
// them decides where the list goes.
//
// It never moves a reader who scrolled up, a list under a finger or a pressed
// pointer, or one of which only a part is loaded.

import { onBeforeUnmount, onMounted, type Ref } from 'vue'

/** How far from the end still counts as the end (zoomed pages round). */
const END_SLACK_PX = 4
/** How much of the old end of a row stays in view: what was added may stand where the last control was. */
const KEEP_PX = 72
/** A wheel or a key that leads up: for this long a scroll is the reader's, whatever the rows do. */
const UPWARD_MS = 500
const UPWARD_KEYS = ['ArrowUp', 'PageUp', 'Home']
const HOLDS = ['pointerdown', 'touchstart'] as const
const TURNS = ['wheel', 'keydown'] as const
// A finger that starts to pan gets a pointercancel while it is still down: for touch only the touch events count.
const RELEASES = ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'blur'] as const

/** A row that got taller, and how tall it was. */
interface Grown { row: Element; before: number }

/** Towards the end, but not past where the highest row that grew begins, or grew where that is out of view. */
function towardsEnd(box: HTMLElement, grown: Grown[]) {
  const [first] = grown.map(({ row, before }) => ({ top: row.getBoundingClientRect().top - box.getBoundingClientRect().top, before })).sort((a, b) => a.top - b.top)
  const { top, before } = first!
  // A row that was out of view altogether holds nothing back.
  const stop = top >= 0 ? top : top + before > 0 ? Math.max(0, top + before - KEEP_PX) : box.scrollHeight
  box.scrollTop += stop
}

/** Listens without holding the scroll up; returns how to stop. */
function listen(on: EventTarget, names: readonly string[], handler: (e: Event) => void) {
  for (const name of names) on.addEventListener(name, handler, { passive: true })
  return () => { for (const name of names) on.removeEventListener(name, handler) }
}

/** Notes how tall the rows are now, and says which of them grew. */
function noteHeights(entries: ResizeObserverEntry[], heights: WeakMap<Element, number>) {
  const grown: Grown[] = []
  for (const { target } of entries) {
    const height = target.getBoundingClientRect().height
    const before = heights.get(target)
    heights.set(target, height)
    if (before !== undefined && height > before) grown.push({ row: target, before })
  }
  return grown
}

/** Whether a row has changed its height and the observer has not told of it yet; it does in the same frame. */
function resizing(content: HTMLElement | null, heights: WeakMap<Element, number>) {
  return [...(content?.children ?? [])].some(row => heights.has(row) && heights.get(row) !== row.getBoundingClientRect().height)
}

/** `rows` is the element whose children are the rows, where that is not the list itself. */
export function useStayAtEnd(list: Ref<HTMLElement | null>, partial: () => boolean = () => false, rows: Ref<HTMLElement | null> = list) {
  // As the reader left it. Only their own scrolling and ours change it: the browser
  // moves the list after it has measured, so the answer is still the one from before.
  let atEnd = true
  let held = false
  let upward = -Infinity
  const heights = new WeakMap<Element, number>()
  let sizes: ResizeObserver | undefined
  let changed: MutationObserver | undefined
  let element: HTMLElement | null = null
  let offs: (() => void)[] = []

  /** How tall the content was when this last looked. */
  let known = 0

  function judge(height: number) {
    if (!element) return
    atEnd = height - element.scrollTop - element.clientHeight <= END_SLACK_PX
    known = element.scrollHeight
  }
  const look = () => judge(element?.scrollHeight ?? 0)
  // A scroll is told a frame late, and more may have grown by then: our own move, or the browser
  // pulling the list back when a row got shorter. So it is held against the height seen before.
  // While a row has another height than the one last seen, the list may have been moved without the
  // reader: a button that goes makes the row shorter for a moment, and the browser pulls the list back.
  const scrolled = () => {
    const keep = atEnd && performance.now() - upward > UPWARD_MS && element?.scrollHeight !== known && resizing(rows.value, heights)
    judge(known)
    if (keep) atEnd = true
  }
  const hold = () => { held = true }
  const turn = (e: Event) => {
    if (e instanceof WheelEvent ? e.deltaY < 0 : UPWARD_KEYS.includes((e as KeyboardEvent).key)) upward = performance.now()
  }
  const release = (e: Event) => {
    if (e.type.startsWith('pointer') && (e as PointerEvent).pointerType === 'touch') return
    held = false
  }

  function resized(entries: ResizeObserverEntry[]) {
    const grown = noteHeights(entries, heights)
    if (element) known = element.scrollHeight
    if (!grown.length || !element || !atEnd || partial()) return
    // Left where it is, it is no longer at the end, and the next growth must not catch up with a jump.
    if (held) atEnd = false
    else {
      towardsEnd(element, grown)
      look()
    }
  }

  function follow(row: Node) {
    if (row instanceof Element) sizes?.observe(row)
  }

  onMounted(() => {
    element = list.value
    const content = rows.value
    if (!element || !content || typeof ResizeObserver === 'undefined') return
    known = element.scrollHeight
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
    offs = [listen(element, ['scroll'], scrolled), listen(element, HOLDS, hold), listen(element, TURNS, turn), listen(window, RELEASES, release)]
  })

  onBeforeUnmount(() => {
    sizes?.disconnect()
    changed?.disconnect()
    for (const off of offs) off()
  })
}
