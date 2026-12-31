import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, ref, useTemplateRef } from 'vue'
import { useStayAtEnd } from './useStayAtEnd'

// A list of 600 px; the rows say how tall they are, and the list is their sum.
const VIEW = 600
let observed: Set<Element>
let measure: (rows: Element[]) => void
beforeEach(() => {
  observed = new Set()
  vi.stubGlobal('ResizeObserver', class implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      measure = rows => callback(rows.filter(r => observed.has(r)).map(target => ({ target }) as ResizeObserverEntry), this)
    }
    observe = (row: Element) => { observed.add(row) }
    unobserve = (row: Element) => { observed.delete(row) }
    disconnect = () => observed.clear()
  })
})
afterEach(() => vi.unstubAllGlobals())

async function list(heights: number[], partial = ref(false)) {
  const rows = ref(heights.map((height, id) => ({ id, height })))
  const w = mount(defineComponent({
    setup() {
      useStayAtEnd(useTemplateRef<HTMLElement>('list'), () => partial.value)
      return () => h('div', { ref: 'list' }, rows.value.map(row => h('p', { key: row.id, 'data-height': row.height })))
    }
  }), { attachTo: document.body })
  const el = w.element as HTMLElement
  const height = (row: Element) => Number((row as HTMLElement).dataset.height)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return new DOMRect(0, 0, 100, height(this)) })
  let top = 0
  const total = () => [...el.children].reduce((sum, row) => sum + height(row), 0)
  Object.defineProperties(el, {
    clientHeight: { value: VIEW },
    scrollHeight: { get: total },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, total() - VIEW)) } }
  })
  measure([...el.children])
  const api = {
    el,
    rows,
    /** The reader, or the app, moves the list. */
    scrollTo(value: number) { el.scrollTop = value; el.dispatchEvent(new Event('scroll')) },
    async grow(index: number, by: number) {
      rows.value[index]!.height += by
      await nextTick()
      measure([...el.children])
    },
    async add(more: number) {
      rows.value.push({ id: rows.value.length, height: more })
      await nextTick()
      await Promise.resolve()
      measure([...el.children])
    },
    fromEnd: () => total() - el.scrollTop - VIEW,
    done: () => w.unmount()
  }
  return api
}

describe('a list read at its end', () => {
  it('stays there while a row it shows grows, more than once', async () => {
    const l = await list([500, 400])
    l.scrollTo(300)
    await l.grow(1, 90)
    expect(l.fromEnd()).toBe(0)
    await l.grow(0, 40)
    expect(l.fromEnd()).toBe(0)
  })

  it('does not move a reader who scrolled up, however little', async () => {
    const l = await list([500, 400])
    l.scrollTo(270)
    await l.grow(1, 90)
    expect(l.el.scrollTop).toBe(270)
  })

  it('leaves a row that is added to whoever added it, such as older messages that load', async () => {
    const l = await list([500, 400])
    l.scrollTo(300)
    await l.add(200)
    expect(l.el.scrollTop).toBe(300)
  })

  it('follows the growth of a row that was added later', async () => {
    const l = await list([500, 400])
    await l.add(200)
    l.scrollTo(500)
    await l.grow(2, 60)
    expect(l.fromEnd()).toBe(0)
  })

  it('does not follow while only a part of the messages is loaded', async () => {
    const partial = ref(true)
    const l = await list([500, 400], partial)
    l.scrollTo(300)
    await l.grow(1, 90)
    expect(l.el.scrollTop).toBe(300)
  })

  it.each([['pointerdown', 'pointerup'], ['touchstart', 'touchend']])('does not jump under a finger (%s), nor catch up afterwards', async (down, up) => {
    const l = await list([500, 400])
    l.scrollTo(300)
    l.el.dispatchEvent(new Event(down))
    await l.grow(1, 90)
    expect(l.el.scrollTop).toBe(300)
    window.dispatchEvent(new Event(up))
    await l.grow(1, 30)
    expect(l.el.scrollTop).toBe(300)
    l.scrollTo(420)
    await l.grow(1, 30)
    expect(l.fromEnd()).toBe(0)
  })

  it('is at its end again when it is too short to scroll, whatever was read before', async () => {
    const l = await list([500, 400])
    l.scrollTo(0)
    l.rows.value = [{ id: 9, height: 100 }]
    await nextTick()
    await Promise.resolve()
    measure([...l.el.children])
    await l.grow(0, 700)
    expect(l.fromEnd()).toBe(0)
  })

  it('stops watching when it goes', async () => {
    const l = await list([500, 400])
    l.done()
    expect(observed.size).toBe(0)
  })
})
