import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  canRecordVoice, iosTooOldToRecord, RECORDING_BITS_PER_SECOND, RECORDING_LIMIT_MS, RECORDING_MAX_BYTES, recordingProblem, recordingRoom
} from './voiceRecording'

const iphone = (version: string) => `Mozilla/5.0 (iPhone; CPU iPhone OS ${version} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1`

afterEach(() => {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'mediaDevices')
})

const microphone = () => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => undefined } })

describe('whether a browser can record a voice message', () => {
  it('asks for exactly the form the server takes', () => {
    microphone()
    const asked = vi.fn(() => true)
    vi.stubGlobal('MediaRecorder', { isTypeSupported: asked })
    expect(canRecordVoice()).toBe(true)
    expect(asked).toHaveBeenCalledWith('audio/webm;codecs=opus')
  })

  it('says no without a recorder, without the form, and on a page without https', () => {
    microphone()
    expect(canRecordVoice()).toBe(false)
    vi.stubGlobal('MediaRecorder', { isTypeSupported: () => false })
    expect(canRecordVoice()).toBe(false)
    Reflect.deleteProperty(navigator, 'mediaDevices')
    vi.stubGlobal('MediaRecorder', { isTypeSupported: () => true })
    expect(canRecordVoice()).toBe(false)
  })

  it.each([['17_6_1', true], ['18_3', true], ['18_4', false], ['18_6', false], ['26_0', false]])('iOS %s is too old: %s', (version, old) => {
    expect(iosTooOldToRecord(iphone(version))).toBe(old)
  })

  it('takes no other system for an old iPhone', () => {
    expect(iosTooOldToRecord('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15')).toBe(false)
  })
})

describe('how much a recording may hold', () => {
  it('ends just before five minutes, far below what the server refuses', () => {
    expect(RECORDING_LIMIT_MS).toBeGreaterThan(299_000)
    expect(RECORDING_LIMIT_MS).toBeLessThan(300_000)
    expect(RECORDING_BITS_PER_SECOND / 8 * RECORDING_LIMIT_MS / 1000).toBeLessThan(RECORDING_MAX_BYTES / 2)
  })

  it('stays below the smaller of the server limit and the upload limit of the member', () => {
    expect(recordingRoom(null)).toBeLessThan(RECORDING_MAX_BYTES)
    expect(recordingRoom(null)).toBeGreaterThan(RECORDING_MAX_BYTES * 0.9)
    expect(recordingRoom(100)).toBe(recordingRoom(null))
    expect(recordingRoom(1)).toBeLessThan(1024 * 1024)
  })
})

describe('what went wrong with the microphone', () => {
  it.each([
    ['NotAllowedError', 'blocked'], ['SecurityError', 'blocked'], ['NotFoundError', 'missing'], ['OverconstrainedError', 'missing'],
    ['NotReadableError', 'busy'], ['AbortError', 'busy'], ['NotSupportedError', 'failed']
  ])('%s: %s', (name, problem) => {
    expect(recordingProblem(new DOMException('', name))).toBe(problem)
  })

  it('does not trip over something that is no error', () => {
    expect(recordingProblem('nothing')).toBe('failed')
  })
})
