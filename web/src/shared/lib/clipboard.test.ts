import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { copyToClipboard } from './clipboard'
import { copyCodeBlock, openConfirmedLink } from './markdownActions'
import { pendingConfirm } from './confirm'
import { useToastStore } from '../../stores/toast'

const writeText = vi.fn()

beforeEach(() => {
  setActivePinia(createPinia())
  writeText.mockReset().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
})
afterEach(() => vi.unstubAllGlobals())

describe('copying nothing', () => {
  it('leaves the clipboard as it is and does not say copied', async () => {
    expect(await copyToClipboard('', 'Copied')).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
    expect(useToastStore().toasts).toEqual([])
  })

  it('is what the button of an empty code block does', async () => {
    const block = document.createElement('div')
    block.innerHTML = '<div class="md-codeblock-wrap"><button></button><pre><code></code></pre></div>'
    await copyCodeBlock(block.querySelector('button')!)
    expect(writeText).not.toHaveBeenCalled()
    expect(useToastStore().toasts).toEqual([])
  })
})

describe('a link in a message', () => {
  it('is asked about by its address where it names no host', async () => {
    const link = document.createElement('a')
    link.setAttribute('href', 'https://talk.example/page')
    const asked = openConfirmedLink(link)
    expect(pendingConfirm.value?.excerpt).toBe('https://talk.example/page')
    expect(pendingConfirm.value?.body).toContain('https://talk.example/page')
    pendingConfirm.value?.resolve(false)
    await asked
  })

  it('that lost its address is asked about with none rather than failing', async () => {
    const asked = openConfirmedLink(document.createElement('a'))
    expect(pendingConfirm.value?.excerpt).toBe('')
    pendingConfirm.value?.resolve(false)
    await asked
  })
})
