// A microphone and a recorder a test plays itself: the test DOM has neither.
import { vi } from 'vitest'
import { mount } from '@vue/test-utils'
import ChatComposer from './components/ChatComposer.vue'
import { useChatStore } from '../stores/chat'
import { useServerFeaturesStore } from '../stores/serverFeatures'
import { SWAP_MS } from './composables/useSwapGuard'
import { channelFixture, fixtureId } from '../test-fixtures.fixture'

class FakeTrack {
  stopped = false
  onended: (() => void) | null = null
  stop() { this.stopped = true }
}

export class FakeRecorder {
  static made: FakeRecorder[] = []
  static isTypeSupported = (type: string) => type === 'audio/webm;codecs=opus'
  /** What the next recorder does instead of starting. */
  static refusal: Error | null = null
  /** A recorder that never says "stop". */
  static mute = false
  state: 'inactive' | 'recording' = 'inactive'
  slice = 0
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(readonly stream: MediaStream, readonly options: MediaRecorderOptions) {
    if (FakeRecorder.refusal) throw FakeRecorder.refusal
    FakeRecorder.made.push(this)
  }

  start(slice: number) { this.state = 'recording'; this.slice = slice }
  give(size: number) { this.ondataavailable?.({ data: new Blob([new Uint8Array(size)]) }) }
  /** The last sound comes after stop(), as in browsers. */
  stop() {
    this.state = 'inactive'
    if (FakeRecorder.mute) return
    queueMicrotask(() => { this.give(FakeRecorder.lastSlice); this.onstop?.() })
  }
  static lastSlice = 500
}

class FakeAudioContext {
  state = 'running'
  createAnalyser() {
    return { fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => { samples.fill(0); samples[7] = -microphone.level } }
  }
  createMediaStreamSource() { return { connect: () => undefined } }
  close() { return Promise.resolve() }
  resume() { return Promise.resolve() }
}

export const microphone = {
  tracks: [] as FakeTrack[],
  level: 0.5,
  /** Answers instead of the microphone. */
  answer: null as (() => Promise<never>) | null,
  asked: vi.fn<(constraints: MediaStreamConstraints) => void>(),
  open: () => microphone.tracks.filter(track => !track.stopped).length
}

/** Fake timers, a microphone that is granted at once, and a server that lists voice messages. */
export function installMicrophone() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] })
  FakeRecorder.made = []
  FakeRecorder.refusal = null
  FakeRecorder.mute = false
  FakeRecorder.lastSlice = 500
  Object.assign(microphone, { tracks: [], level: 0.5, answer: null, asked: vi.fn() })
  vi.stubGlobal('MediaRecorder', FakeRecorder)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: (constraints: MediaStreamConstraints) => {
        microphone.asked(constraints)
        if (microphone.answer) return microphone.answer()
        const track = new FakeTrack()
        microphone.tracks.push(track)
        return Promise.resolve({ getTracks: () => [track], getAudioTracks: () => [track] })
      }
    }
  })
  useServerFeaturesStore().list = ['messages.voice']
}

export function removeMicrophone() {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'mediaDevices')
}

export const recorder = () => FakeRecorder.made.at(-1)!

/** Lets promises settle without moving the clock. */
export const settle = () => vi.advanceTimersByTimeAsync(0)

export function openChannel(id = fixtureId(5), name = 'general') {
  useChatStore().activeChannel = channelFixture({ id, name, type: 'text' })
}

export const mountComposer = (props: Record<string, unknown> = {}) => mount(ChatComposer, {
  props: { modelValue: '', canSend: true, canAttach: true, placeholder: 'Message', ...props },
  global: { directives: { tooltip: () => undefined } },
  attachTo: document.body
})

type Shown = { find: ReturnType<typeof mountComposer>['find']; get: ReturnType<typeof mountComposer>['get'] }

/** Until buttons that took each other's place are ready again. */
export const ready = () => vi.advanceTimersByTimeAsync(SWAP_MS)

/** Shows the microphone long enough to be pressed, presses it and records for `ms`. */
export async function record(w: Shown, ms = 3000) {
  await ready()
  await w.get('[data-voice-record]').trigger('click')
  await settle()
  await vi.advanceTimersByTimeAsync(ms)
}

export async function stop(w: Shown) {
  await w.get('[data-voice-stop]').trigger('click')
  await settle()
  await ready()
}
