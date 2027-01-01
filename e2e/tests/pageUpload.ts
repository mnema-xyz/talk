import type { Page } from '@playwright/test'

export interface PageUpload {
  /** Text fields; they go before the file, because the server reads the form as a stream. */
  fields?: Record<string, string>
  name: string
  type: string
  bytes: Uint8Array
}

/**
 * Posts a form with one file from inside the page and answers with the status and the text; status 0 when no answer came.
 *
 * One route() anywhere makes Playwright pause every request of WebKit, and a paused form knows its file only by address.
 * Collected in that pause, the file goes out empty without an error ("file is empty"). So the page holds both until the answer.
 */
export function uploadInPage(page: Page, path: string, { fields = {}, name, type, bytes }: PageUpload): Promise<{ status: number; text: string }> {
  return page.evaluate(async ({ path, fields, name, type, base64 }) => {
    const blob = new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], { type })
    const form = new FormData()
    for (const [field, value] of Object.entries(fields)) form.append(field, value)
    form.append('file', blob, name)
    const page = globalThis as typeof globalThis & { heldUploads?: Set<unknown> }
    const held = page.heldUploads ??= new Set()
    const upload = { form, blob }
    held.add(upload)
    try {
      const res = await fetch(path, { method: 'POST', body: form, credentials: 'same-origin' })
      return { status: res.status, text: await res.text() }
    } catch (error) {
      return { status: 0, text: String(error) }
    } finally {
      held.delete(upload)
    }
  }, { path, fields, name, type, base64: Buffer.from(bytes).toString('base64') })
}
