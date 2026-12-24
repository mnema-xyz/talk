import { describe, expect, it, vi } from 'vitest'
import type { MediaCall } from './api'
import { SOURCE_MIC } from './frame'
import { ENGINE_WAIT_MS, lazyBrowserMediaCall, MAX_QUEUED, preloadCallMedia } from './lazyCall'

function engineCall(): MediaCall & { log: string[] } {
  const log: string[] = []
  return {
    log,
    start: (channel, user) => { log.push(`start ${channel} ${user}`) },
    roster: ids => { log.push(`roster ${ids.join(',')}`) },
    receive: (from, wire) => { log.push(`receive ${from} ${wire}`) },
    resume: () => { log.push('resume') },
    stop: () => { log.push('stop') },
    onKey: () => { log.push('onKey') },
    onWire: () => { log.push('onWire') },
    onNotice: () => { log.push('onNotice') },
    onVerification: () => { log.push('onVerification') },
    protectSender: () => true,
    prepareIncoming: () => true,
    protectIncoming: () => true,
    canSeal: () => Promise.resolve(true)
  }
}

function lazy() {
  const engine = engineCall()
  const load = vi.fn(() => Promise.resolve({ browserMediaCall: () => engine }))
  return { call: lazyBrowserMediaCall(load), engine, load }
}

describe('lazy call media', () => {
  it('loads nothing until a join asks whether it can seal, then answers for the engine', async () => {
    const { call, load } = lazy()
    expect(load).not.toHaveBeenCalled()
    expect(await call.canSeal?.()).toBe(true)
    expect(load).toHaveBeenCalledTimes(1)
    await call.canSeal?.()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('arms no line before the engine is here and every line after', async () => {
    const { call } = lazy()
    expect(call.protectSender(undefined as never, SOURCE_MIC)).toBe(false)
    expect(call.prepareIncoming(undefined as never)).toBe(false)
    expect(call.protectIncoming(undefined, 'u', SOURCE_MIC)).toBe(false)
    await call.canSeal?.()
    expect(call.protectSender(undefined as never, SOURCE_MIC)).toBe(true)
    expect(call.prepareIncoming(undefined as never)).toBe(true)
    expect(call.protectIncoming(undefined, 'u', SOURCE_MIC)).toBe(true)
  })

  it('hands the engine listeners and early calls, in the order they came', async () => {
    const { call, engine } = lazy()
    call.onKey(() => undefined)
    call.start('c1', 'me')
    call.roster(['a', 'b'])
    call.receive('a', 'wire')
    call.resume()
    await call.canSeal?.()
    expect(engine.log).toEqual(['onKey', 'start c1 me', 'roster a,b', 'receive a wire', 'resume'])
    call.onNotice(() => undefined)
    call.stop()
    expect(engine.log.slice(-2)).toEqual(['onNotice', 'stop'])
  })

  it('drops what waits when the call is stopped before the engine arrives', async () => {
    const { call, engine } = lazy()
    call.start('c1', 'me')
    call.stop()
    await call.canSeal?.()
    expect(engine.log).toEqual([])
  })

  it('refuses the join after a failed load and fetches again for the next one', async () => {
    const engine = engineCall()
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('chunk failed'))
      .mockResolvedValue({ browserMediaCall: () => engine })
    const call = lazyBrowserMediaCall(load)
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(call.canSeal?.()).rejects.toThrow('chunk failed')
    expect(log).toHaveBeenCalled()
    log.mockRestore()
    expect(await call.canSeal?.()).toBe(true)
    expect(load).toHaveBeenCalledTimes(2)
  })
})

describe('an engine that cannot be had', () => {
  it('does not stay refused when building it threw once', async () => {
    const engine = engineCall()
    let first = true
    const load = vi.fn(() => Promise.resolve({ browserMediaCall: () => {
      if (first) { first = false; throw new Error('no worker') }
      return engine
    } }))
    const call = lazyBrowserMediaCall(load)
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(call.canSeal?.()).rejects.toThrow('no worker')
    log.mockRestore()
    expect(await call.canSeal?.()).toBe(true)
  })

  it('refuses a join when the download stalls, and tries again for the next one', async () => {
    vi.useFakeTimers()
    try {
      const engine = engineCall()
      const load = vi.fn()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue({ browserMediaCall: () => engine })
      const call = lazyBrowserMediaCall(load)
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const refused = expect(call.canSeal?.()).rejects.toThrow('did not load in time')
      await vi.advanceTimersByTimeAsync(ENGINE_WAIT_MS + 1)
      await refused
      log.mockRestore()
      expect(await call.canSeal?.()).toBe(true)
    } finally { vi.useRealTimers() }
  })

  it('keeps only a bounded number of calls waiting and arms nothing meanwhile', async () => {
    const engine = engineCall()
    let arrive: (e: { browserMediaCall: () => MediaCall }) => void = () => {}
    const call = lazyBrowserMediaCall(() => new Promise(resolve => { arrive = resolve }))
    for (let i = 0; i < MAX_QUEUED + 500; i++) call.receive('a', 'wire')
    expect(call.protectSender(undefined as never, SOURCE_MIC)).toBe(false)
    expect(call.protectIncoming(undefined, 'u', SOURCE_MIC)).toBe(false)
    const sealed = call.canSeal?.()
    arrive({ browserMediaCall: () => engine })
    await sealed
    expect(engine.log.filter(line => line.startsWith('receive'))).toHaveLength(MAX_QUEUED)
  })
})

describe('an engine that arrives late or without a seal check', () => {
  it('builds the engine once when a slower earlier download arrives after a newer one', async () => {
    vi.useFakeTimers()
    try {
      const engine = engineCall()
      const build = vi.fn(() => engine)
      let late: (e: { browserMediaCall: () => MediaCall }) => void = () => {}
      const load = vi.fn()
        .mockReturnValueOnce(new Promise(resolve => { late = resolve }))
        .mockResolvedValue({ browserMediaCall: build })
      const call = lazyBrowserMediaCall(load)
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const first = expect(call.canSeal?.()).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(ENGINE_WAIT_MS + 1)
      await first
      log.mockRestore()
      expect(await call.canSeal?.()).toBe(true)
      late({ browserMediaCall: build })
      await vi.advanceTimersByTimeAsync(1)
      expect(build).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  it('takes every line for working until the engine is here, then asks it', async () => {
    const line = {} as RTCRtpReceiver
    const call = lazyBrowserMediaCall(() => Promise.resolve({ browserMediaCall: () => ({ ...engineCall(), carried: () => false }) as MediaCall }))
    expect(call.carried?.(line)).toBe(true)
    await call.canSeal?.()
    expect(call.carried?.(line)).toBe(false)
    const older = lazyBrowserMediaCall(() => Promise.resolve({ browserMediaCall: () => engineCall() as MediaCall }))
    await older.canSeal?.()
    expect(older.carried?.(line)).toBe(true)
  })

  it('takes an engine without a seal check as able, and stops it once it is here', async () => {
    const engine = engineCall()
    const { canSeal: _unused, ...withoutCheck } = engine
    void _unused
    const call = lazyBrowserMediaCall(() => Promise.resolve({ browserMediaCall: () => withoutCheck as MediaCall }))
    expect(await call.canSeal?.()).toBe(true)
    call.stop()
    expect(engine.log).toEqual(['stop'])
  })

  it('runs the idle fetch of the preload', () => {
    const idle = vi.fn((run: () => void) => run())
    vi.stubGlobal('requestIdleCallback', idle)
    try { preloadCallMedia() } finally { vi.unstubAllGlobals() }
    expect(idle).toHaveBeenCalledTimes(1)
  })
})

describe('preloading the call media', () => {
  it('waits for an idle moment, or a short delay where the browser has none', () => {
    vi.useFakeTimers()
    const idle = vi.fn()
    vi.stubGlobal('requestIdleCallback', idle)
    preloadCallMedia()
    expect(idle).toHaveBeenCalledTimes(1)
    vi.stubGlobal('requestIdleCallback', undefined)
    preloadCallMedia()
    expect(vi.getTimerCount()).toBe(1)
    vi.clearAllTimers()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })
})
