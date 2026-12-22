import { computed } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const FENCE = '```js\nconst a = 1\n```'

// A fresh module per test: whether the highlighter is loaded is the state under test.
async function fresh() {
  vi.resetModules()
  const [{ renderMarkdown }, code] = await Promise.all([import('../markdown'), import('./codeHtml')])
  return { renderMarkdown, ...code }
}

beforeEach(() => vi.resetModules())

describe('code block highlighting loads on demand', () => {
  it('shows escaped plain text first, then the same block highlighted, and a computed renders again', async () => {
    const { renderMarkdown, loadHighlighter } = await fresh()
    const html = computed(() => renderMarkdown(FENCE))
    expect(html.value).toContain('<code class="hljs">const a = 1</code>')
    expect(html.value).not.toContain('hljs-keyword')
    await loadHighlighter()
    expect(html.value).toContain('hljs-keyword')
    expect(html.value).toContain('md-code-lang')
  })

  it('escapes code with no language or an unknown one, loaded or not', async () => {
    const { codeHtml, loadHighlighter } = await fresh()
    expect(codeHtml('<b>&</b>', '')).toBe('&lt;b&gt;&amp;&lt;/b&gt;')
    await loadHighlighter()
    expect(codeHtml('<b>&</b>', '')).toBe('&lt;b&gt;&amp;&lt;/b&gt;')
    expect(codeHtml('<b>', 'nope')).toBe('&lt;b&gt;')
  })
})

describe('a highlighter that cannot be fetched', () => {
  it('leaves the code as escaped text and is asked for again by the next block', async () => {
    vi.doMock('./highlight', () => { throw new Error('chunk failed') })
    const { codeHtml, loadHighlighter } = await fresh()
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await loadHighlighter()
    expect(log).toHaveBeenCalled()
    expect(codeHtml('a < b', 'js')).toBe('a &lt; b')
    log.mockRestore()
    vi.doUnmock('./highlight')
  })
})
