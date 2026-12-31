import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, ref, useTemplateRef } from 'vue'
import { useStayAtEnd } from './useStayAtEnd'
import { fakeLayout } from './useStayAtEnd.fixture'

let layout: ReturnType<typeof fakeLayout>
beforeEach(() => { layout = fakeLayout() })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

async function list(heights: number[], partial = ref(false)) {
  const rows = ref(heights.map((_, id) => id))
  const w = mount(defineComponent({
    setup() {
      useStayAtEnd(useTemplateRef<HTMLElement>('list'), () => partial.value)
      return () => h('div', { ref: 'list' }, rows.value.map(id => h('p', { key: id })))
    }
  }), { attachTo: document.body })
  const el = w.element as HTMLElement
  const page = layout.lay(el)
  heights.forEach((px, i) => page.set(el.children[i]!, px))
  layout.measure()
  /** The rows change, and the observers hear of it. */
  const settle = async () => { await nextTick(); await Promise.resolve(); layout.measure() }
  return {
    ...page,
    el,
    grow: (index: number, by: number) => page.grow(el.children[index]!, by),
    async add(px: number) {
      rows.value.push(rows.value.length)
      await nextTick()
      page.set(el.children[el.children.length - 1]!, px)
      await settle()
    },
    async replace(px: number[]) {
      rows.value = px.map((_, i) => 100 + i)
      await nextTick()
      px.forEach((height, i) => page.set(el.children[i]!, height))
      await settle()
    },
    done: () => w.unmount()
  }
}

describe('a list read at its end', () => {
  it('stays there while a row it shows grows, more than once', async () => {
    const l = await list([500, 400])
    l.scrollTo(300)
    l.grow(1, 90)
    expect(l.fromEnd()).toBe(0)
    l.grow(1, 40)
    expect(l.fromEnd()).toBe(0)
  })

  it('stays there when the row grows again before the list has heard of its own move', async () => {
    const l = await list([500, 400])
    l.scrollTo(300)
    l.grow(1, 40)
    l.set(l.el.children[1]!, 509)
    l.el.dispatchEvent(new Event('scroll'))
    layout.measure()
    expect(l.fromEnd()).toBe(0)
  })

  it('stays there when a row gets shorter and grows again before that scroll is told', async () => {
    const l = await list([500, 400])
    l.scrollTo(300)
    // "Waiting" is shorter than the button was: the browser pulls the list back.
    l.set(l.el.children[1]!, 380)
    layout.measure()
    l.el.scrollTop = 280
    l.set(l.el.children[1]!, 480)
    l.el.dispatchEvent(new Event('scroll'))
    layout.measure()
    expect(l.fromEnd()).toBe(0)
  })

  it('stays there when a row was shorter for a moment, and the list was pulled back, before it grew', async () => {
    const l = await list([500, 400])
    l.scrollTo(300)
    // The row is 16 px taller now; on the way there it was 21 px shorter than before.
    l.set(l.el.children[1]!, 416)
    l.scrollTo(279)
    layout.measure()
    expect(l.fromEnd()).toBe(0)
    l.grow(1, 69)
    expect(l.fromEnd()).toBe(0)
  })

  it.each([['a wheel', () => new WheelEvent('wheel', { deltaY: -100 })], ['a key', () => new KeyboardEvent('keydown', { key: 'PageUp' })]])('leaves a reader who goes up with %s just as a row changes', async (_, turn) => {
    const l = await list([500, 400])
    l.scrollTo(300)
    l.el.dispatchEvent(turn())
    l.set(l.el.children[1]!, 416)
    l.scrollTo(150)
    layout.measure()
    expect(l.el.scrollTop).toBe(150)
  })

  it('shows a row that outgrows the list from its beginning', async () => {
    const l = await list([500, 400])
    l.scrollTo(300)
    l.grow(1, 1500)
    expect(l.el.scrollTop).toBe(500)
  })

  it('follows a row that already began above the view all the way', async () => {
    const l = await list([900, 100])
    l.scrollTo(400)
    l.grow(0, 80)
    expect(l.fromEnd()).toBe(0)
  })

  it('keeps in view where a row grew that already began above it, as in the low chat of a Talk', async () => {
    const l = await list([900, 100])
    l.scrollTo(400)
    // 500 px of the row are in view, so 1500 px more would push their place out.
    l.grow(0, 1500)
    expect(l.el.scrollTop).toBe(828)
  })

  it('does not move a reader who scrolled up, however little', async () => {
    const l = await list([500, 400])
    l.scrollTo(270)
    l.grow(1, 90)
    expect(l.el.scrollTop).toBe(270)
  })

  it('leaves a row that is added to whoever added it, such as older messages that load', async () => {
    const l = await list([500, 400])
    l.scrollTo(300)
    await l.add(200)
    expect(l.el.scrollTop).toBe(300)
  })

  it('leaves a reader at the end of a part whose next page landed below them', async () => {
    const l = await list([500, 400])
    l.scrollTo(300)
    await l.add(900)
    l.grow(2, 90)
    expect(l.el.scrollTop).toBe(300)
  })

  it('follows the growth of a row that was added later, once the reader is at the end again', async () => {
    const l = await list([500, 400])
    await l.add(200)
    l.scrollTo(500)
    l.grow(2, 60)
    expect(l.fromEnd()).toBe(0)
  })

  it('does not follow while only a part of the messages is loaded', async () => {
    const l = await list([500, 400], ref(true))
    l.scrollTo(300)
    l.grow(1, 90)
    expect(l.el.scrollTop).toBe(300)
  })

  it.each([['pointerdown', 'pointerup'], ['touchstart', 'touchend']])('does not jump under a finger (%s), nor catch up afterwards', async (down, up) => {
    const l = await list([500, 400])
    l.scrollTo(300)
    l.el.dispatchEvent(new Event(down))
    l.grow(1, 90)
    expect(l.el.scrollTop).toBe(300)
    window.dispatchEvent(new Event(up))
    l.grow(1, 30)
    expect(l.el.scrollTop).toBe(300)
    l.scrollTo(420)
    l.grow(1, 30)
    expect(l.fromEnd()).toBe(0)
  })

  it('holds still under a finger that starts to pan, which ends the pointer and not the touch', async () => {
    const l = await list([500, 400])
    l.scrollTo(300)
    l.el.dispatchEvent(new Event('touchstart'))
    window.dispatchEvent(Object.assign(new Event('pointercancel'), { pointerType: 'touch' }))
    l.grow(1, 90)
    expect(l.el.scrollTop).toBe(300)
  })

  it('is at its end again when it is too short to scroll, whatever was read before', async () => {
    const l = await list([500, 400])
    l.scrollTo(0)
    await l.replace([500, 50])
    l.grow(1, 100)
    expect(l.fromEnd()).toBe(0)
  })

  it('stops watching when it goes', async () => {
    const l = await list([500, 400])
    l.done()
    expect(layout.watched()).toBe(0)
  })
})
