import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import RoundSheet from './RoundSheet.vue'
import { setLocale } from '../../i18n'
import { useCompactLayout } from '../../shared/composables/useCompactLayout'

const compact = useCompactLayout().isCompact
let w: ReturnType<typeof mount> | undefined
let top = 700
const anchor = document.createElement('div')
anchor.getBoundingClientRect = () => new DOMRect(256, top, 760, 52)

async function open() {
  w = mount(RoundSheet, { props: { anchor }, slots: { default: '<input id="first"><button type="button">Ask</button>' }, attachTo: document.body })
  await flushPromises()
}
const panel = () => document.querySelector<HTMLElement>('[data-testid="round-panel"]')
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')

beforeEach(() => { setLocale('en'); top = 700; compact.value = false })
afterEach(() => { w?.unmount(); compact.value = false; document.body.innerHTML = '' })

describe('the frame of the "Who\'s in?" form', () => {
  it('is a panel above the composer, named and with the focus in it', async () => {
    await open()
    expect(panel()?.style.bottom).toBe(`${window.innerHeight - 700 + 14}px`)
    expect(panel()?.style.maxHeight).toBe('678px')
    expect(document.getElementById(panel()!.getAttribute('aria-labelledby')!)?.textContent).toBe('Who’s in?')
    expect(document.activeElement?.id).toBe('first')
  })

  it('closes with Escape and with a press beside it, not with one in it or on its button', async () => {
    const button = document.body.appendChild(document.createElement('button'))
    button.setAttribute('data-round-button', '')
    await open()
    for (const inside of [document.getElementById('first')!, button]) inside.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(w!.emitted('close')).toBeUndefined()
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(w!.emitted('close')).toHaveLength(1)
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(w!.emitted('close')).toHaveLength(2)
  })

  it('is a dialog on a phone, and where the window has no room above the composer', async () => {
    compact.value = true
    await open()
    expect(panel()).toBeNull()
    expect(dialog()?.getAttribute('aria-modal')).toBe('true')
    document.querySelector<HTMLButtonElement>('[data-dialog-close]')!.click()
    await flushPromises()
    expect(w!.emitted('close')).toHaveLength(1)
    w!.unmount()
    compact.value = false
    top = 300
    await open()
    expect(panel()).toBeNull()
    expect(dialog()).not.toBeNull()
  })

  it('follows the window', async () => {
    await open()
    top = 300
    window.dispatchEvent(new Event('resize'))
    await flushPromises()
    expect(panel()).toBeNull()
    expect(dialog()).not.toBeNull()
  })
})
