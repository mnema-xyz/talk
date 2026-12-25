import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, shallowRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clock } from '../../../lib/media/clock'
import type { Cx } from './state'

const applyAudioSettings = vi.fn<(cx: Cx) => Promise<void>>()
const refreshAudioDevices = vi.fn()
let awayMs = 0
vi.mock('./returnCall', async (original) => ({
  ...await original<typeof import('./returnCall')>(),
  serverHeard: () => ({ mono: clock.now() - awayMs, wall: clock.wall() - awayMs }),
}))
vi.mock('./camera', () => ({ stopCamera: vi.fn() }))
vi.mock('./screen', () => ({ stopScreenShare: vi.fn() }))
vi.mock('./audioSettings', () => ({ applyAudioSettings: (cx: Cx) => applyAudioSettings(cx) }))
vi.mock('./micPipeline', () => ({ refreshAudioDevices: (cx: Cx) => refreshAudioDevices(cx) }))

const { installDeviceChangeWatcher } = await import('./deviceChange')

function microphone(readyState = 'live') {
  const track = Object.assign(new EventTarget(), { readyState })
  return {
    stream: { getAudioTracks: () => [track] },
    /** What the browser does when it ends the capture itself. */
    end() { track.readyState = 'ended'; track.dispatchEvent(new Event('ended')) },
  }
}

function cx(readyState: string, opts: { raw?: boolean, inCall?: boolean, muted?: boolean, mic?: ReturnType<typeof microphone> } = {}): Cx {
  const { stream } = opts.mic ?? microphone(readyState)
  const voice = {
    currentChannelId: opts.inCall === false ? null : 'ch-1',
    isMuted: opts.muted ?? false,
    toggleMute: vi.fn(() => { voice.isMuted = !voice.isMuted }),
  }
  const st = {
    rawMicStream: opts.raw ? stream : null,
    localAudioStream: shallowRef(stream),
    localCameraStream: shallowRef(null),
    localScreenStream: shallowRef(null),
  }
  return { voice, st } as unknown as Cx
}

function install(c: Cx) {
  const devices = new EventTarget() as EventTarget & Record<string, unknown>
  vi.stubGlobal('navigator', { mediaDevices: devices })
  const scope = effectScope()
  scope.run(() => installDeviceChangeWatcher(c))
  return { devices, scope }
}

/** Lets a capture that was started finish, and the watcher see a new stream. */
async function settle() {
  await nextTick()
  await new Promise(resolve => setTimeout(resolve))
}

beforeEach(() => {
  setActivePinia(createPinia())
  awayMs = 0
  applyAudioSettings.mockResolvedValue()
})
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

describe('the browser ending the microphone during a call', () => {
  it('captures again at once, whichever stream holds the capture', () => {
    for (const raw of [false, true]) {
      const mic = microphone()
      install(cx('live', { raw, mic }))
      mic.end()
    }
    expect(applyAudioSettings).toHaveBeenCalledTimes(2)
  })

  it('listens to the microphone that replaced the first one, and no longer to the first', async () => {
    const first = microphone()
    const second = microphone()
    const c = cx('live', { mic: first })
    install(c)
    c.st.localAudioStream.value = second.stream as unknown as MediaStream
    await settle()
    first.end()
    expect(applyAudioSettings).not.toHaveBeenCalled()
    second.end()
    expect(applyAudioSettings).toHaveBeenCalledTimes(1)
  })

  it('captures once when the device list reports the same loss, and tries again at a later change', async () => {
    const mic = microphone()
    const { devices } = install(cx('live', { mic }))
    mic.end()
    devices.dispatchEvent(new Event('devicechange'))
    expect(applyAudioSettings).toHaveBeenCalledTimes(1)
    // The capture failed (permission withdrawn): the ended track stays and nothing tries by itself.
    await settle()
    expect(applyAudioSettings).toHaveBeenCalledTimes(1)
    devices.dispatchEvent(new Event('devicechange'))
    expect(applyAudioSettings).toHaveBeenCalledTimes(2)
  })

  it('does nothing outside a call', () => {
    const mic = microphone()
    install(cx('live', { mic, inCall: false }))
    mic.end()
    expect(applyAudioSettings).not.toHaveBeenCalled()
  })

  it('mutes an open microphone first after minutes away, and leaves a muted one muted', () => {
    for (const muted of [false, true]) {
      awayMs = 3 * 60_000
      const mic = microphone()
      const c = cx('live', { mic, muted })
      install(c)
      mic.end()
      expect(c.voice.isMuted).toBe(true)
      expect(c.voice.toggleMute).toHaveBeenCalledTimes(muted ? 0 : 1)
    }
    expect(applyAudioSettings).toHaveBeenCalledTimes(2)
  })

  it('leaves a call that was gone for too long to the rule of time', () => {
    awayMs = 11 * 60_000
    const mic = microphone()
    install(cx('live', { mic }))
    mic.end()
    expect(applyAudioSettings).not.toHaveBeenCalled()
  })
})
