// The inner HTML of a fenced code block. highlight.js with its 28 languages is
// a large chunk that most pages never need, so it is fetched when the first
// block with a language is rendered; until then (and when the fetch fails) the
// code shows as escaped plain text in the same <pre>, so nothing moves when the
// colours arrive. The loaded flag is reactive: a computed that rendered a block
// early renders it again once the highlighter is there.
import { shallowRef } from 'vue'
import { escapeHtml } from './escape'

type Highlight = (code: string, lang: string) => string | null

const highlighter = shallowRef<Highlight | null>(null)
let loading: Promise<void> | undefined

/** Fetches the highlighter once; a failed fetch is tried again by the next block. */
export function loadHighlighter(): Promise<void> {
  loading ??= import('./highlight').then(({ highlightCode }) => { highlighter.value = highlightCode }).catch((error: unknown) => {
    loading = undefined
    console.error('code highlighting: could not load', error)
  })
  return loading
}

/** The inner HTML of a <code> element: highlighted when possible, else escaped. */
export function codeHtml(code: string, lang: string): string {
  if (!lang) return escapeHtml(code)
  if (!highlighter.value) {
    void loadHighlighter()
    return escapeHtml(code)
  }
  return highlighter.value(code, lang) ?? escapeHtml(code)
}
