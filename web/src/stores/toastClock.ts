// The countdowns after which toasts go away by themselves. One stands still while the pointer or focus is on its toast,
// so there is time to read it, and all of them while nobody sees the page.
import { onScopeDispose } from 'vue'
import { onVisibilityChange, pageHidden } from '../shared/lib/pageVisibility'

const MIN_RESUME_MS = 1000

/** Belongs to the scope it is made in; `ended` is called with the id of each countdown that ran out. */
export function createToastClock(ended: (id: number) => void) {
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  // The time each countdown still has left as it last started or stopped.
  const left = new Map<number, { ms: number; since: number }>()
  const held = new Set<number>()

  function arm(id: number, ms: number) {
    left.set(id, { ms, since: Date.now() })
    if (!pageHidden.value) timers.set(id, setTimeout(() => ended(id), ms))
  }

  function drop(id: number) {
    clearTimeout(timers.get(id))
    timers.delete(id)
    left.delete(id)
    held.delete(id)
  }

  function stop(id: number) {
    const entry = left.get(id)
    if (!entry || !timers.has(id)) return
    clearTimeout(timers.get(id))
    timers.delete(id)
    left.set(id, { ms: Math.max(entry.ms - (Date.now() - entry.since), 0), since: entry.since })
  }

  function start(id: number) {
    const entry = left.get(id)
    if (!entry || timers.has(id) || held.has(id)) return
    arm(id, Math.max(entry.ms, MIN_RESUME_MS))
  }

  /** The pointer or focus is on the toast. */
  function pause(id: number) {
    held.add(id)
    stop(id)
  }

  /** It is not any more: the countdown goes on, with at least a second to spare. */
  function resume(id: number) {
    held.delete(id)
    start(id)
  }

  onScopeDispose(onVisibilityChange((hidden) => { for (const id of [...left.keys()]) (hidden ? stop : start)(id) }))
  return { arm, drop, pause, resume }
}
