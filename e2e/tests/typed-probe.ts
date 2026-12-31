import type { Page } from '@playwright/test'

/** Diagnosis only: writes down every change of a text field, with who made it. */
export async function watchField(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { log: string[] }; w.log = []
    const say = (s: string) => w.log.push(`${Math.round(performance.now())} ${s}`)
    const d = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!
    Object.defineProperty(HTMLTextAreaElement.prototype, 'value', { ...d, set(this: HTMLTextAreaElement, v: string) { if (v !== d.get!.call(this)) say(`set ${JSON.stringify(d.get!.call(this))} -> ${JSON.stringify(v)} ${new Error().stack?.split('\n').slice(1, 7).map(l => l.replace(/https?:\/\/[^/]+/, '')).join(' < ')}`); d.set!.call(this, v) } })
    for (const n of ['beforeinput', 'input', 'focusin', 'focusout']) addEventListener(n, e => { const t = e.target as HTMLTextAreaElement; say(`${n} ${document.hasFocus()} ${t.tagName} ${t.tagName === 'TEXTAREA' ? JSON.stringify(d.get!.call(t)) : ''}`) }, true)
    new MutationObserver(ms => { for (const m of ms) { if (m.type === 'attributes' && (m.target as Element).tagName === 'TEXTAREA') say(`${m.attributeName}=${(m.target as Element).getAttribute(m.attributeName!)}`); for (const n of m.addedNodes) if (n instanceof Element && (n.matches('textarea') || n.querySelector('textarea'))) say('textarea added'); for (const n of m.removedNodes) if (n instanceof Element && (n.matches('textarea') || n.querySelector('textarea'))) say('textarea removed') } }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled', 'placeholder'] })
  })
}

/** Says whether the words are still in the field, and what happened to it. */
export async function tell(page: Page, value: string, name: string) {
  const log = await page.evaluate(() => (window as unknown as { log?: string[] }).log ?? [])
  const kept = value === '@Teamm'
  console.log([`[typed] ${name} ${kept ? 'KEPT' : 'LOST'} ${JSON.stringify(value)}`, ...(kept && !name.startsWith('order') ? [] : log.map(l => `[typed]   ${l}`))].join('\n'))
}
