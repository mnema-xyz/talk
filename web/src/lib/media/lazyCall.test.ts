import { describe, expect, it, vi } from 'vitest'
import type { MediaCall } from './api'
import { lazyBrowserMediaCall, preloadCallMedia } from './lazyCall'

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
    expect(call.protectSender(undefined as never, 'mic')).toBe(false)
    expect(call.prepareIncoming(undefined as never)).toBe(false)
    expect(call.protectIncoming(undefined, 'u', 'mic')).toBe(false)
    await call.canSeal?.()
    expect(call.protectSender(undefined as never, 'mic')).toBe(true)
    expect(call.prepareIncoming(undefined as never)).toBe(true)
    expect(call.protectIncoming(undefined, 'u', 'mic')).toBe(true)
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
    expect(await call.canSeal?.()).toBe(false)
    expect(log).toHaveBeenCalled()
    log.mockRestore()
    expect(await call.canSeal?.()).toBe(true)
    expect(load).toHaveBeenCalledTimes(2)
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
