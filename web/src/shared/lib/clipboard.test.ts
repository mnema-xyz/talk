import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { copyToClipboard } from './clipboard'
import { copyCodeBlock } from './markdownActions'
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
