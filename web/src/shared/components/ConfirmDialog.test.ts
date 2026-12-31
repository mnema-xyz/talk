import { requireValue } from '../../test-fixtures.fixture'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import ConfirmDialog from './ConfirmDialog.vue'
import { confirm, pendingConfirm } from '../lib/confirm'

let wrapper!: ReturnType<typeof mount<typeof ConfirmDialog>>
afterEach(() => {
  wrapper?.unmount()
  pendingConfirm.value = null
  document.body.innerHTML = ''
})

const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].filter(b => !b.hasAttribute('data-dialog-close'))

describe('another way out', () => {
  const ask = async (run: () => void) => {
    wrapper = mount(ConfirmDialog, { attachTo: document.body })
    const answer = confirm({ title: 'Delete?', body: 'It goes.', note: 'Or only call it off.', confirmLabel: 'Delete anyway', cancelLabel: 'Keep', danger: true, alternative: { label: 'Call it off', run } })
    await nextTick()
    await nextTick()
    return answer
  }
  const press = (at: number) => { const all = buttons(); requireValue(all[at]).click(); return all }

  it('runs instead: the answer is no, and Keep holds the focus', async () => {
    const run = vi.fn<() => void>()
    const answer = ask(run)
    await nextTick(); await nextTick(); await nextTick()
    const described = document.querySelector('[role="alertdialog"]')?.getAttribute('aria-describedby')?.split(' ') ?? []
    expect(described.map(id => document.getElementById(id)?.textContent)).toEqual(['It goes.', 'Or only call it off.'])
    expect(buttons().map(b => b.textContent?.trim())).toEqual(['Call it off', 'Delete anyway', 'Keep'])
    expect(document.activeElement).toBe(buttons()[2])
    press(0)
    expect(await answer).toBe(false)
    expect(run).toHaveBeenCalledOnce()
    expect(pendingConfirm.value).toBeNull()
  })

  it.each([[1, true], [2, false]])('does not run for button %i', async (at, expected) => {
    const run = vi.fn<() => void>()
    const answer = ask(run)
    await nextTick(); await nextTick()
    press(at)
    expect(await answer).toBe(expected)
    expect(run).not.toHaveBeenCalled()
  })
})

describe('confirm() + ConfirmDialog', () => {
  it('cancels an old destructive approval and removes its excerpt before another host mounts', async () => {
    wrapper = mount(ConfirmDialog, { attachTo: document.body })
    const old = confirm({ title: 'Delete in instance A?', excerpt: 'Private A excerpt', danger: true })
    await nextTick()
    wrapper.unmount()
    expect(await old).toBe(false)
    expect(pendingConfirm.value).toBeNull()
    wrapper = mount(ConfirmDialog, { attachTo: document.body })
    await nextTick()
    expect(document.body.textContent).not.toContain('Private A excerpt')
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    const current = confirm({ title: 'Instance B action' })
    await nextTick()
    requireValue(buttons()[1]).click()
    expect(await current).toBe(true)
  })
  it('names the object, focuses Cancel by default and resolves false on Cancel', async () => {
    wrapper = mount(ConfirmDialog, { attachTo: document.body })
    const p = confirm({ title: 'Delete #music?', body: 'This cannot be undone.', confirmLabel: 'Delete', danger: true })
    await nextTick()
    await nextTick()
    const dlg = document.querySelector('[role="alertdialog"]')
    expect(requireValue(dlg).textContent).toContain('Delete #music?')
    const [cancel, ok] = buttons()
    expect(requireValue(cancel).textContent.trim()).toBe('Abbrechen')
    expect(requireValue(ok).textContent.trim()).toBe('Delete')
    expect(requireValue(ok).className).toContain('btn-danger-solid')
    expect(document.activeElement).toBe(cancel)
    requireValue(cancel).click()
    expect(await p).toBe(false)
    await nextTick()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it('resolves true on confirm', async () => {
    wrapper = mount(ConfirmDialog, { attachTo: document.body })
    const p = confirm({ title: 'Sicher?', confirmLabel: 'Ja' })
    await nextTick()
    requireValue(buttons()[1]).click()
    expect(await p).toBe(true)
  })

  it('resolves false on Escape', async () => {
    wrapper = mount(ConfirmDialog, { attachTo: document.body })
    const p = confirm({ title: 'Sicher?' })
    await nextTick()
    await nextTick()
    requireValue(document.activeElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(await p).toBe(false)
  })

  it('a second request cancels the first', async () => {
    wrapper = mount(ConfirmDialog, { attachTo: document.body })
    const first = confirm({ title: 'A' })
    const second = confirm({ title: 'B' })
    expect(await first).toBe(false)
    await nextTick()
    expect(requireValue(document.querySelector('[role="alertdialog"]')).textContent).toContain('B')
    requireValue(pendingConfirm.value).resolve(true)
    expect(await second).toBe(true)
  })
})

it('renders excerpt and explicit cancel label while defaulting the confirm label', async () => {
  wrapper = mount(ConfirmDialog, { attachTo: document.body })
  const promise = confirm({ title: 'Archive?', excerpt: 'Selected message', cancelLabel: 'Keep' })
  await nextTick()
  expect(requireValue(document.querySelector('[role="alertdialog"]')).textContent).toContain('Selected message')
  expect(requireValue(buttons()[0]).textContent).toBe('Keep')
  expect(requireValue(buttons()[1]).textContent).toBe('Bestätigen')
  requireValue(buttons()[0]).click()
  expect(await promise).toBe(false)
})
