import { effectScope } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Cx } from './state'

const applyAudioSettings = vi.fn()
const refreshAudioDevices = vi.fn()
vi.mock('./audioSettings', () => ({ applyAudioSettings: (cx: Cx) => applyAudioSettings(cx) }))
vi.mock('./micPipeline', () => ({ refreshAudioDevices: (cx: Cx) => refreshAudioDevices(cx) }))

const { installDeviceChangeWatcher } = await import('./deviceChange')

function cx(readyState: string, opts: { raw?: boolean, inCall?: boolean } = {}): Cx {
  const stream = { getAudioTracks: () => [{ readyState }] }
  return {
    voice: { currentChannelId: opts.inCall === false ? null : 'ch-1' },
    st: { rawMicStream: opts.raw ? stream : null, localAudioStream: { value: stream } }
  } as unknown as Cx
}

function install(c: Cx) {
  const devices = new EventTarget() as EventTarget & Record<string, unknown>
  vi.stubGlobal('navigator', { mediaDevices: devices })
  const scope = effectScope()
  scope.run(() => installDeviceChangeWatcher(c))
  return { devices, scope }
}

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('the device list changing during a call', () => {
  it('captures again only when the microphone in use ended, whichever stream holds it', () => {
    for (const raw of [false, true]) {
      const { devices } = install(cx('ended', { raw }))
      devices.dispatchEvent(new Event('devicechange'))
    }
    expect(applyAudioSettings).toHaveBeenCalledTimes(2)
    const { devices } = install(cx('live'))
    devices.dispatchEvent(new Event('devicechange'))
    const idle = install(cx('ended', { inCall: false }))
    idle.devices.dispatchEvent(new Event('devicechange'))
    expect(applyAudioSettings).toHaveBeenCalledTimes(2)
    expect(refreshAudioDevices).toHaveBeenCalledTimes(4)
  })

  it('stops listening when its scope ends', () => {
    const { devices, scope } = install(cx('ended'))
    scope.stop()
    devices.dispatchEvent(new Event('devicechange'))
    expect(refreshAudioDevices).not.toHaveBeenCalled()
  })

  it('does nothing without a media devices API', () => {
    vi.stubGlobal('navigator', undefined)
    expect(() => installDeviceChangeWatcher(cx('ended'))).not.toThrow()
  })
})
