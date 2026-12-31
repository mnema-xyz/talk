import { afterEach, describe, expect, it, vi } from 'vitest'
import { openVoiceMeter } from './voiceMeter'

afterEach(() => vi.unstubAllGlobals())

const stream = {} as MediaStream

/** An audio context in the given state whose microphone delivers these samples. */
function context(state: AudioContextState, samples: number[] = []) {
  const made = {
    state,
    resume: vi.fn(() => Promise.reject(new Error('no gesture yet'))),
    close: vi.fn(() => Promise.reject(new Error('closed already'))),
    createAnalyser: () => ({ fftSize: 0, getFloatTimeDomainData: (into: Float32Array) => into.set(samples) }),
    createMediaStreamSource: () => ({ connect: () => undefined })
  }
  vi.stubGlobal('AudioContext', class { constructor() { return made } })
  return made
}

describe('the loudness of the microphone', () => {
  it('is its loudest sample, whichever side of zero', () => {
    context('running', [0.1, -0.7, 0.3])
    expect(openVoiceMeter(stream).level()).toBeCloseTo(0.7)
  })

  it('wakes a context that sleeps until the member touched the page, again and again until it runs', () => {
    const audio = context('suspended')
    const meter = openVoiceMeter(stream)
    meter.level()
    meter.level()
    expect(audio.resume).toHaveBeenCalledTimes(2)
    audio.state = 'running'
    meter.level()
    expect(audio.resume).toHaveBeenCalledTimes(2)
  })

  it('gives its context back; one that is closed already is no error', async () => {
    const audio = context('running')
    openVoiceMeter(stream).close()
    expect(audio.close).toHaveBeenCalledOnce()
    await Promise.resolve()
  })

  it('is silence where the browser gives no context', () => {
    vi.stubGlobal('AudioContext', class { constructor() { throw new Error('none left') } })
    const meter = openVoiceMeter(stream)
    expect(meter.level()).toBe(0)
    expect(() => meter.close()).not.toThrow()
  })
})
