import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TrustedTypeRules } from './trustedTypes'
import dfnWorkerUrl from '../../talk/lib/dfn/dfnWorker.ts?worker&url'
import mediaFrameWorkerUrl from '../../lib/media/mediaFrameWorker.ts?worker&url'

/**
 * The browser's policy factory under `trusted-types <allowed>` without
 * 'allow-duplicates': values are opaque objects, a name the page's policy does
 * not list is refused, and so is a second policy of a name that is taken.
 */
function stubTrustedTypes(allowed: string[]) {
  const created: string[] = []
  const factory = {
    createPolicy(name: string, rules: TrustedTypeRules<unknown[]>) {
      if (!allowed.includes(name)) throw new TypeError(`Policy "${name}" disallowed.`)
      if (created.includes(name)) throw new TypeError(`Policy with name "${name}" already exists.`)
      created.push(name)
      return {
        createHTML: (input: string, ...args: unknown[]) => ({ policy: name, html: rules.createHTML?.(input, ...args) }),
        createScriptURL: (input: string, ...args: unknown[]) => ({ policy: name, url: rules.createScriptURL?.(input, ...args) })
      }
    }
  }
  vi.stubGlobal('trustedTypes', factory)
  return { created, factory }
}

const APP_POLICIES = ['mnema-script-url', 'mnema-emoji-picker']
const passThrough = { createHTML: (html: string) => html, createScriptURL: (url: string) => url }

async function load() {
  vi.resetModules()
  return import('./trustedTypes')
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('without Trusted Types in the browser', () => {
  it('passes worker script addresses and picker templates on as plain strings', async () => {
    const { ownScriptUrl, emojiPickerTemplate, createTrustedTypePolicy } = await load()
    expect(ownScriptUrl('/sw.js')).toBe('/sw.js')
    expect(emojiPickerTemplate('<div class="picker"></div>')).toBe('<div class="picker"></div>')
    expect(createTrustedTypePolicy('anything', { createHTML: html => html })).toBeNull()
  })
})

describe('the policy names of the app', () => {
  it('are taken as soon as the module has loaded, before the picker is opened', async () => {
    const { created, factory } = stubTrustedTypes(APP_POLICIES)
    await load()
    expect(created).toEqual(APP_POLICIES)
    expect(() => factory.createPolicy('mnema-emoji-picker', passThrough)).toThrow(/already exists/)
    expect(() => factory.createPolicy('mnema-script-url', passThrough)).toThrow(/already exists/)
  })

  it('hands the picker its templates through the policy created at start-up', async () => {
    stubTrustedTypes(APP_POLICIES)
    const { emojiPickerTemplate } = await load()
    expect(emojiPickerTemplate('<div class="picker"></div>')).toEqual({ policy: 'mnema-emoji-picker', html: '<div class="picker"></div>' })
  })

  it('fall back to plain strings when the page does not allow them', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    stubTrustedTypes([])
    const { ownScriptUrl, emojiPickerTemplate } = await load()
    expect(ownScriptUrl('/sw.js')).toBe('/sw.js')
    expect(emojiPickerTemplate('<b></b>')).toBe('<b></b>')
    expect(warn).toHaveBeenCalledWith('Trusted Types policy mnema-script-url not created:', expect.any(TypeError))
    expect(warn).toHaveBeenCalledWith('Trusted Types policy mnema-emoji-picker not created:', expect.any(TypeError))
  })
})

describe.each([
  { build: 'the production build', dev: false, worker: '/assets/mediaFrameWorker-BhT3x9Qa.js' },
  { build: 'the dev server', dev: true, worker: mediaFrameWorkerUrl },
  { build: 'the dev server', dev: true, worker: dfnWorkerUrl }
])('worker script addresses in $build ($worker)', ({ dev, worker }) => {
  async function policy() {
    vi.stubEnv('DEV', dev)
    vi.stubEnv('PROD', !dev)
    stubTrustedTypes(APP_POLICIES)
    return (await load()).ownScriptUrl
  }
  const made = (path: string) => ({ policy: 'mnema-script-url', url: `${window.location.origin}${path}` })

  it('accepts the worker script and the service worker', async () => {
    const ownScriptUrl = await policy()
    expect(ownScriptUrl(worker)).toEqual(made(worker))
    expect(ownScriptUrl('/sw.js')).toEqual(made('/sw.js'))
    expect(ownScriptUrl(`${window.location.origin}/sw.js`)).toEqual(made('/sw.js'))
  })

  it('refuses a same-origin address that is not a script of the build', async () => {
    const ownScriptUrl = await policy()
    for (const path of ['/api/media/7c1d/evil.js', '/api/emoji/12', '/uploads/evil.js', '/', '/sw.js/x', '/sw.jsx', '/assetsx/worker.js', '/assets/../api/media/7c1d/evil.js', '/assets/%2e%2e/api/x']) {
      expect(() => ownScriptUrl(path), path).toThrow(/not one of the app's own/)
    }
  })

  it('accepts only the single frame worker blob this module fetched and built itself', async () => {
    vi.stubEnv('DEV', false)
    vi.stubEnv('PROD', true)
    stubTrustedTypes(APP_POLICIES)
    const mod = await load()
    expect('keepOwnWorkerBlob' in mod).toBe(false)
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('self.onmessage = () => {}', {
      status: 200,
      headers: { 'content-type': 'text/javascript; charset=utf-8' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const revoke = vi.spyOn(URL, 'revokeObjectURL')

    const first = await mod.keepOwnWorkerScript('/assets/mediaFrameWorker-a.js')
    expect(first).toMatch(/^blob:/)
    expect(fetchMock).toHaveBeenCalledWith(
      `${window.location.origin}/assets/mediaFrameWorker-a.js`,
      expect.objectContaining({ redirect: 'error', credentials: 'same-origin', signal: expect.any(AbortSignal) }),
    )
    expect(mod.ownScriptUrl(first!)).toEqual({ policy: 'mnema-script-url', url: first })
    expect(() => mod.ownScriptUrl(`blob:${window.location.origin}/other`)).toThrow(/another origin/)
    expect(() => mod.ownScriptUrl('blob:https://evil.example/11111111-1111-1111-1111-111111111111')).toThrow(/another origin/)

    // Replacing revokes and forgets the previous blob so at most one is ever trusted.
    const second = await mod.keepOwnWorkerScript('/assets/mediaFrameWorker-b.js')
    expect(second).toMatch(/^blob:/)
    expect(second).not.toBe(first)
    expect(revoke).toHaveBeenCalledWith(first)
    expect(() => mod.ownScriptUrl(first!)).toThrow(/another origin/)
    expect(mod.ownScriptUrl(second!)).toEqual({ policy: 'mnema-script-url', url: second })

    // Dropping a mismatched address keeps the live blob; dropping the live one revokes and forgets it.
    mod.forgetOwnWorkerBlob(first!)
    expect(mod.ownScriptUrl(second!)).toEqual({ policy: 'mnema-script-url', url: second })
    mod.forgetOwnWorkerBlob(second!)
    expect(revoke).toHaveBeenCalledWith(second)
    expect(() => mod.ownScriptUrl(second!)).toThrow(/another origin/)
  })

  it('refuses another origin, data: and blob:', async () => {
    const ownScriptUrl = await policy()
    for (const url of [
      'https://elsewhere.example/assets/worker.js',
      '//elsewhere.example/sw.js',
      'data:text/javascript,1',
      'blob:null/5c1c7a52-0f6e-4c0b-9b0a-4a4c4d0e9f11',
      `blob:${window.location.origin}/5c1c7a52-0f6e-4c0b-9b0a-4a4c4d0e9f11`
    ]) {
      expect(() => ownScriptUrl(url), url).toThrow(/another origin/)
    }
  })
})

describe('the production build', () => {
  it('refuses the source paths only the dev server serves', async () => {
    vi.stubEnv('DEV', false)
    stubTrustedTypes(APP_POLICIES)
    const { ownScriptUrl } = await load()
    expect(() => ownScriptUrl('/src/lib/media/mediaFrameWorker.ts?worker_file&type=module')).toThrow(/not one of the app's own/)
  })

  it('refuses non-asset, cross-origin and malformed URLs before fetching', async () => {
    vi.stubEnv('DEV', false)
    stubTrustedTypes(APP_POLICIES)
    const { keepOwnWorkerScript } = await load()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    for (const bad of [
      'https://evil.example/assets/worker.js',
      '/api/media/evil.js',
      '/sw.js',
      '/assets/../api/evil.js',
      'blob:https://evil.example/123',
      'data:text/javascript,1',
      'http://[invalid',
    ]) {
      expect(await keepOwnWorkerScript(bad), bad).toBeNull()
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses redirects, non-200 status, opaque responses, mismatched URLs, non-JS types and empty bodies', async () => {
    vi.stubEnv('DEV', false)
    stubTrustedTypes(APP_POLICIES)
    const { keepOwnWorkerScript } = await load()
    const createObj = vi.spyOn(URL, 'createObjectURL')
    const jsHeaders = new Headers({ 'content-type': 'text/javascript; charset=utf-8' })
    const fakeRes = (over: Record<string, unknown>) => ({
      status: 200,
      redirected: false,
      type: 'basic',
      url: `${window.location.origin}/assets/worker.js`,
      headers: jsHeaders,
      arrayBuffer: async () => new TextEncoder().encode('code').buffer,
      ...over,
    })
    const cases = [
      fakeRes({ status: 404 }),
      fakeRes({ status: 204 }),
      fakeRes({ status: 206 }),
      fakeRes({ redirected: true }),
      fakeRes({ type: 'opaque' }),
      fakeRes({ type: 'opaqueredirect' }),
      fakeRes({ url: 'https://captive.example/login.html' }),
      fakeRes({ url: `${window.location.origin}/login` }),
      fakeRes({ url: 'http://[bad' }),
      fakeRes({ headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }) }),
      fakeRes({ headers: new Headers({ 'content-type': 'text/html; note="text/javascript"' }) }),
      fakeRes({ headers: new Headers({ 'content-type': 'text/plain' }) }),
      fakeRes({ headers: new Headers() }),
      fakeRes({ arrayBuffer: async () => new ArrayBuffer(0) }),
    ]
    for (const response of cases) {
      vi.stubGlobal('fetch', vi.fn(async () => response))
      expect(await keepOwnWorkerScript('/assets/worker.js')).toBeNull()
    }
    expect(createObj).not.toHaveBeenCalled()
  })

  it('aborts a stalled worker fetch or body read at the time limit', async () => {
    vi.useFakeTimers()
    try {
      vi.stubEnv('DEV', false)
      stubTrustedTypes(APP_POLICIES)
      const { keepOwnWorkerScript, WORKER_FETCH_TIMEOUT_MS } = await load()
      vi.stubGlobal('fetch', vi.fn((_u: RequestInfo | URL, init?: RequestInit) => new Promise((_r, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })))
      const stalledHeaders = keepOwnWorkerScript('/assets/worker.js')
      await vi.advanceTimersByTimeAsync(WORKER_FETCH_TIMEOUT_MS + 1)
      expect(await stalledHeaders).toBeNull()

      vi.stubGlobal('fetch', vi.fn(async () => ({
        status: 200,
        redirected: false,
        type: 'basic',
        url: `${window.location.origin}/assets/worker.js`,
        headers: new Headers({ 'content-type': 'application/javascript' }),
        arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
      })))
      const stalledBody = keepOwnWorkerScript('/assets/worker.js')
      await vi.advanceTimersByTimeAsync(WORKER_FETCH_TIMEOUT_MS + 1)
      expect(await stalledBody).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels an in-flight fetch when forgotten and works under the desktop custom scheme', async () => {
    vi.stubEnv('DEV', false)
    vi.stubGlobal('location', new URL('mnema://localhost/c/1'))
    stubTrustedTypes(APP_POLICIES)
    const { keepOwnWorkerScript, forgetOwnWorkerBlob, ownScriptUrl } = await load()
    let finish!: (res: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve })))
    const pending = keepOwnWorkerScript('/assets/worker.js')
    forgetOwnWorkerBlob()
    finish(new Response('code', { status: 200, headers: { 'content-type': 'text/javascript' } }))
    expect(await pending).toBeNull()

    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      redirected: false,
      type: 'basic',
      url: 'mnema://localhost/assets/worker.js',
      headers: new Headers({ 'content-type': 'text/javascript' }),
      arrayBuffer: async () => new TextEncoder().encode('code').buffer,
    })))
    const kept = await keepOwnWorkerScript('/assets/worker.js')
    expect(kept).toMatch(/^blob:/)
    expect(ownScriptUrl(kept!)).toEqual({ policy: 'mnema-script-url', url: kept })
    forgetOwnWorkerBlob()
  })
})
