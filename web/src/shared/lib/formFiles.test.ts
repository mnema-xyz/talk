import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from './api'
import { platform } from './platform'

const sources = import.meta.glob<string>(['../../**/*.vue', '../../**/*.ts', '!../../**/*.test.ts', '!../../**/*.fixture.ts', '!../../**/*.d.ts', '!../../third_party/**'], {
  query: '?raw', import: 'default', eager: true
})

/** Takes what is handed to the browser, by fetch and by XHR, and answers 200. */
function takeForms(): FormData[] {
  const taken: FormData[] = []
  vi.stubGlobal('fetch', vi.fn((_path: string, init: RequestInit) => {
    taken.push(init.body as FormData)
    return Promise.resolve(new Response('{}'))
  }))
  vi.stubGlobal('XMLHttpRequest', class {
    upload = { onprogress: null as ((e: object) => void) | null }
    onload = () => {}
    status = 200
    responseText = '{}'
    open() {}
    getResponseHeader() { return null }
    send(form: FormData) {
      taken.push(form)
      this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 })
      this.onload()
    }
  })
  return taken
}

function formWith(file: File): FormData {
  const form = new FormData()
  form.append('content', 'a picture')
  form.append('file', file)
  form.append('last', 'after the file')
  return form
}

const picked = () => new File(['picture'], 'Café menu.png', { type: 'image/png', lastModified: 1_700_000_000_000 })

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe.each([['without progress', {}], ['with progress', { onUploadProgress: vi.fn() }]])('a form sent %s', (_name, options) => {
  it('carries each picked file in a File of its own, unchanged in name, type, date and bytes', async () => {
    const taken = takeForms()
    const file = picked()
    await api('/api/x', { method: 'POST', form: formWith(file), ...options })
    const sent = taken[0]?.get('file') as File
    expect(sent).not.toBe(file)
    expect([sent.name, sent.type, sent.lastModified, await sent.text()]).toEqual(['Café menu.png', 'image/png', 1_700_000_000_000, 'picture'])
  })

  it('keeps the fields and their order: the server reads the text before the file', async () => {
    const taken = takeForms()
    await api('/api/x', { method: 'POST', form: formWith(picked()), ...options })
    expect([...taken[0] ?? []].map(([name]) => name)).toEqual(['content', 'file', 'last'])
    expect(taken[0]?.get('content')).toBe('a picture')
  })

  it('wraps the file again for a second try', async () => {
    const taken = takeForms()
    const form = formWith(picked())
    await api('/api/x', { method: 'POST', form, ...options })
    await api('/api/x', { method: 'POST', form, ...options })
    expect(taken[1]?.get('file')).not.toBe(taken[0]?.get('file'))
    expect(taken[1]?.get('file')).not.toBe(form.get('file'))
  })

  it('hands the picked file itself to the desktop app, which gets nothing for a wrapped one on macOS', async () => {
    vi.spyOn(platform, 'isTrustedDesktop').mockReturnValue(true)
    const taken = takeForms()
    const file = picked()
    await api('/api/x', { method: 'POST', form: formWith(file), ...options })
    expect(taken[0]?.get('file')).toBe(file)
  })

  it('reads no file: a large one would fill the memory', async () => {
    takeForms()
    const file = picked()
    const reads = [vi.spyOn(file, 'arrayBuffer'), vi.spyOn(file, 'text'), vi.spyOn(file, 'stream')]
    await api('/api/x', { method: 'POST', form: formWith(file), ...options })
    for (const read of reads) expect(read).not.toHaveBeenCalled()
  })
})

it('every form of the app is sent by api(), where its files are wrapped', () => {
  const builders = Object.entries(sources).filter(([path, text]) => text.includes('new FormData(') && !path.endsWith('/formFiles.ts'))
  expect(builders.length).toBeGreaterThan(8)
  const elsewhere = builders.filter(([, text]) => !/\bapi\(/.test(text) || /\bfetch\(|XMLHttpRequest|sendBeacon|xhrUpload/.test(text))
  expect(elsewhere.map(([path]) => path)).toEqual([])
})
