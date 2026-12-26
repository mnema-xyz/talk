import { afterEach, describe, expect, it, vi } from 'vitest'
import { frameWorkerDidNotLoad, frameWorkerSource, loadFrameWorker, markFrameWorkerFailed, onFrameWorkerMissing, resetKeptFrameWorker, retryFrameWorker, whenFrameWorkerMissing } from './frameWorkerKeep'

const jsResponse = (body = 'self.onmessage = () => {}') => new Response(body, {
  status: 200,
  headers: { 'content-type': 'text/javascript; charset=utf-8' },
})

afterEach(() => {
  resetKeptFrameWorker()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('the frame worker copy the page keeps', () => {
  it('asks for the file once, and keeps what comes back', async () => {
    let finish!: (url: string) => void
    const read = vi.fn(() => new Promise<string>(resolve => { finish = resolve }))
    void loadFrameWorker(read)
    void loadFrameWorker(read)
    expect(read).toHaveBeenCalledTimes(1)
    finish('blob:https://app.test/kept-once')
    await vi.waitFor(() => expect(frameWorkerSource()).toBe('blob:https://app.test/kept-once'))
    // Once a copy is held, calling again does not re-fetch.
    await loadFrameWorker(read)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('leaves the built address when there is nothing to keep', async () => {
    const built = frameWorkerSource()
    let finish!: (url: null) => void
    void loadFrameWorker(() => new Promise(resolve => { finish = resolve }))
    finish(null)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(frameWorkerSource()).toBe(built)
    expect(frameWorkerDidNotLoad()).toBe(false)
  })

  it('does not block Talks on a passing fetch error or HTML answer, and tries again on the next join', async () => {
    vi.stubEnv('DEV', false)
    vi.stubEnv('PROD', true)
    const built = frameWorkerSource()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('<!doctype html><html>Login</html>', { status: 200, headers: { 'content-type': 'text/html' } }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(jsResponse())
    vi.stubGlobal('fetch', fetchMock)

    await loadFrameWorker()
    expect(frameWorkerSource()).toBe(built)
    expect(frameWorkerDidNotLoad()).toBe(false)

    retryFrameWorker()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(frameWorkerSource()).toBe(built)
    expect(frameWorkerDidNotLoad()).toBe(false)

    retryFrameWorker()
    await vi.waitFor(() => expect(frameWorkerSource()).toMatch(/^blob:/))
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(frameWorkerDidNotLoad()).toBe(false)
  })

  it('keeps a copy when a different address fails, and revokes and drops it when that copy fails', async () => {
    vi.stubEnv('DEV', false)
    vi.stubEnv('PROD', true)
    vi.stubGlobal('fetch', vi.fn(async () => jsResponse()))
    const revoke = vi.spyOn(URL, 'revokeObjectURL')

    await loadFrameWorker()
    const kept = frameWorkerSource()
    expect(kept).toMatch(/^blob:/)

    markFrameWorkerFailed('/assets/mediaFrameWorker-old.js')
    expect(frameWorkerSource()).toBe(kept)
    expect(frameWorkerDidNotLoad()).toBe(false)
    expect(revoke).not.toHaveBeenCalled()

    markFrameWorkerFailed(kept)
    expect(revoke).toHaveBeenCalledWith(kept)
    expect(frameWorkerDidNotLoad()).toBe(true)
    expect(frameWorkerSource()).not.toMatch(/^blob:/)

    // A later join clears the past failure and tries again.
    retryFrameWorker()
    expect(frameWorkerDidNotLoad()).toBe(false)
    await vi.waitFor(() => expect(frameWorkerSource()).toMatch(/^blob:/))
  })

  it('ignores a stale fetch that finishes after reset', async () => {
    let finish!: (url: string) => void
    const pending = loadFrameWorker(() => new Promise(resolve => { finish = resolve }))
    resetKeptFrameWorker()
    finish('blob:https://app.test/stale')
    await pending
    expect(frameWorkerSource()).not.toBe('blob:https://app.test/stale')
  })

  it('stays quiet while the worker can still be loaded', () => {
    const told = vi.fn()
    whenFrameWorkerMissing(told)
    onFrameWorkerMissing()
    expect(told).not.toHaveBeenCalled()
  })
})
