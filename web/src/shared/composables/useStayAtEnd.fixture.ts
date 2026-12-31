// A stand-in for what jsdom does not lay out: rows with heights in a list of 600 px.
import { vi } from 'vitest'

export const VIEW = 600

export function fakeLayout() {
  const observers: { callback: ResizeObserverCallback; observed: Set<Element>; self: ResizeObserver }[] = []
  vi.stubGlobal('ResizeObserver', class implements ResizeObserver {
    observed = new Set<Element>()
    constructor(callback: ResizeObserverCallback) { observers.push({ callback, observed: this.observed, self: this }) }
    observe = (row: Element) => { this.observed.add(row) }
    unobserve = (row: Element) => { this.observed.delete(row) }
    disconnect = () => this.observed.clear()
  })
  /** Every observer hears about everything it watches. */
  const measure = () => {
    for (const o of observers) o.callback([...o.observed].map(target => ({ target, contentRect: new DOMRect(0, 0, 100, 40) }) as ResizeObserverEntry), o.self)
  }

  return {
    measure,
    watched: () => observers.reduce((sum, o) => sum + o.observed.size, 0),
    /** Gives `list` a layout: the children of `content` are its rows, 100 px each until told otherwise. */
    lay(list: HTMLElement, content: HTMLElement = list) {
      const heights = new Map<Element, number>()
      const height = (row: Element) => heights.get(row) ?? 100
      const rows = () => [...content.children]
      const total = () => rows().reduce((sum, row) => sum + height(row), 0)
      let top = 0
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const at = rows().indexOf(this)
        if (at < 0) return new DOMRect(0, 0, 100, this === list ? VIEW : 0)
        return new DOMRect(0, rows().slice(0, at).reduce((sum, row) => sum + height(row), 0) - top, 100, height(this))
      })
      Object.defineProperties(list, {
        clientHeight: { configurable: true, get: () => VIEW },
        scrollHeight: { configurable: true, get: total },
        scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, total() - VIEW)) } }
      })
      measure()
      return {
        rows,
        set(row: Element, px: number) { heights.set(row, px) },
        grow(row: Element, by: number) { heights.set(row, height(row) + by); measure() },
        /** The reader, or the app, moves the list. */
        scrollTo(value: number) { list.scrollTop = value; list.dispatchEvent(new Event('scroll')) },
        fromEnd: () => total() - list.scrollTop - VIEW
      }
    }
  }
}
