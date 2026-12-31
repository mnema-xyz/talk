import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { setLocale } from '../../i18n'
import { platform } from '../../shared/lib/platform'
import { useChatStore } from '../../stores/chat'
import { usePermissionsStore } from '../../stores/permissions'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useVoiceStore } from '../../stores/voice'
import { fixtureId } from '../../test-fixtures.fixture'
import { clearRecordings, LAST_SLICE_MS } from '../composables/voiceCapture'
import { recordings } from '../composables/voiceRecordings'
import { FakeRecorder, installMicrophone, microphone, mountComposer, openChannel, ready, record, recorder, removeMicrophone, settle, stop } from '../voiceRecorder.fixture'

const { upload } = vi.hoisted(() => ({ upload: vi.fn() }))
vi.mock('../../shared/lib/xhrUpload', () => ({ xhrUpload: upload }))

enableAutoUnmount(afterEach)

const HERE = fixtureId(5)
const api = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
/** Not one request, by either road, has left the page. */
function expectNothingSent() {
  expect(upload).not.toHaveBeenCalled()
  expect(api).not.toHaveBeenCalled()
}
let hidden = false

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  clearRecordings()
  installMicrophone()
  api.mockClear()
  upload.mockClear()
  vi.stubGlobal('fetch', api)
  hidden = false
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') })
  openChannel()
})
afterEach(() => {
  clearRecordings()
  hide(false)
  Reflect.deleteProperty(document, 'visibilityState')
  removeMicrophone()
})

function hide(now: boolean) {
  hidden = now
  document.dispatchEvent(new Event('visibilitychange'))
}

type Shown = ReturnType<typeof mountComposer>
const has = (w: Shown, part: string) => w.find(`[data-voice-${part}]`).exists()
const text = (w: Shown, part: string) => w.get(`[data-voice-${part}]`).text()
const field = (w: Shown) => w.get('textarea').element.parentElement!

describe('the microphone in the composer', () => {
  it('stands where the send button is while there is nothing to send', async () => {
    const w = mountComposer()
    expect(w.get('[data-voice-record]').attributes('aria-label')).toBe('Record a voice message')
    expect(w.find('button.btn-primary').exists()).toBe(false)
    await w.setProps({ modelValue: 'hi' })
    expect(has(w, 'record')).toBe(false)
    expect(w.get('button.btn-primary').attributes('disabled')).toBeUndefined()
  })

  it('is not there on a server that does not list voice messages, and nothing else changes', () => {
    useServerFeaturesStore().list = []
    const w = mountComposer()
    expect(w.html()).not.toContain('voice')
    expect(w.get('button.btn-primary').attributes('disabled')).toBeDefined()
  })

  it('waits while the page is not where its address leads, and records for that place once it is', async () => {
    const w = mountComposer({ held: true })
    await ready()
    expect(has(w, 'record')).toBe(false)
    openChannel(fixtureId(6), 'conversation')
    await w.setProps({ held: false })
    await record(w)
    await stop(w)
    expect(recordings.get(fixtureId(6))).toBeDefined()
    expect(recordings.get(HERE)).toBeUndefined()
  })

  it.each([['write', { canSend: false }], ['attach files', { canAttach: false }]])('is not there for a member who may not %s', (_, props) => {
    expect(has(mountComposer(props), 'record')).toBe(false)
  })

  it('comes only with the channel it records for, while a page loads', async () => {
    useChatStore().activeChannel = null
    const w = mountComposer()
    expect(has(w, 'record')).toBe(false)
    openChannel()
    await settle()
    expect(has(w, 'record')).toBe(true)
  })

  it('is not there in a browser that cannot make the file', () => {
    vi.stubGlobal('MediaRecorder', { isTypeSupported: () => false })
    expect(has(mountComposer(), 'record')).toBe(false)
  })
})

describe('recording', () => {
  it('starts with a tap, shows the time, and ends in the preview with a second tap', async () => {
    const w = mountComposer()
    await record(w, 14_200)
    expect(text(w, 'time')).toBe('0:14')
    expect(field(w).style.display).toBe('none')
    expect(has(w, 'warning')).toBe(false)
    await stop(w)
    expect(has(w, 'recording')).toBe(false)
    expect(text(w, 'line')).toBe('Not sent yet.')
    expect(text(w, 'time')).toBe('0:14')
    expectNothingSent()
  })

  it('asks for one channel, the chosen microphone and a rate that keeps five minutes small', async () => {
    useVoiceStore().selectedInputDeviceId = 'headset'
    await record(mountComposer())
    expect(microphone.asked).toHaveBeenCalledWith({ audio: { channelCount: 1, deviceId: { ideal: 'headset' } } })
    expect(recorder().options).toEqual({ mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 32_000 })
  })

  async function press(w: Shown, ms: number, end = 'pointerup') {
    await ready()
    await w.get('[data-voice-record]').trigger('pointerdown', { button: 0, isPrimary: true })
    await vi.advanceTimersByTimeAsync(ms)
    window.dispatchEvent(new Event(end))
    await settle()
  }

  it.each(['pointerup', 'pointercancel'])('ends when a held button is let go (%s), and sends nothing', async end => {
    const w = mountComposer()
    await press(w, 2000, end)
    expect(has(w, 'preview')).toBe(true)
    expectNothingSent()
  })

  it('goes on after a short press, whose own click does not start it again', async () => {
    const w = mountComposer()
    await press(w, 120)
    await w.get('[data-voice-record]').trigger('click')
    await vi.advanceTimersByTimeAsync(1000)
    expect(has(w, 'recording')).toBe(true)
    expect(FakeRecorder.made).toHaveLength(1)
  })

  it('announces the end from 4:30 on, and ends by itself just before 5:00 with everything kept', async () => {
    const w = mountComposer()
    await record(w, 269_000)
    expect(has(w, 'warning')).toBe(false)
    await vi.advanceTimersByTimeAsync(9000)
    expect(text(w, 'time')).toBe('4:38')
    expect(text(w, 'warning')).toBe('22 seconds left. Then the recording stops and you can listen to it.')
    await vi.advanceTimersByTimeAsync(21_600)
    expect(has(w, 'preview')).toBe(true)
    expect(recordings.get(HERE)?.seconds).toBe(300)
    expect(microphone.open()).toBe(0)
  })

  describe('that would get too large to be sent', () => {
    const LIMIT = 1024 * 1024
    beforeEach(() => {
      usePermissionsStore().info = { owner: false, permissions: 0, max_upload_mb: 1, role_ids: [], top_position: 0, catalog: [], channels: [] }
    })

    /** Records on; every second gives this many bytes. */
    async function goOn(w: Shown, seconds: number, bytes: number) {
      for (let i = 0; i < seconds && has(w, 'recording'); i++) {
        await vi.advanceTimersByTimeAsync(1000)
        recorder().give(bytes)
        await settle()
      }
    }

    it('counts its last thirty seconds down too, second by second, and ends with them', async () => {
      const w = mountComposer()
      await record(w, 0)
      while (!has(w, 'warning')) await goOn(w, 1, 8000)
      const at = Number(text(w, 'time').split(':')[0]) * 60 + Number(text(w, 'time').split(':')[1])
      expect(at).toBeGreaterThan(80)
      expect(at).toBeLessThan(100)
      expect(text(w, 'warning')).toMatch(/^(30|29) seconds left/)
      const said = Number(text(w, 'warning').split(' ')[0])
      // The voice gets quieter: the seconds stay seconds.
      await goOn(w, 10, 2000)
      expect(text(w, 'warning')).toMatch(new RegExp(`^${said - 10} seconds left`))
      await goOn(w, said - 11, 2000)
      expect(has(w, 'recording')).toBe(true)
      await goOn(w, 2, 2000)
      expect(has(w, 'preview')).toBe(true)
      expect(recordings.get(HERE)!.file.size).toBeLessThan(LIMIT)
    })

    it('is not frightened by the head of the file, nor by a loud second', async () => {
      const w = mountComposer()
      await record(w, 100)
      recorder().give(4000)
      await goOn(w, 20, 4200)
      recorder().give(9000)
      await settle()
      expect(has(w, 'warning')).toBe(false)
      expect(has(w, 'recording')).toBe(true)
    })

    it('ends at once when the recorder suddenly gives far too much', async () => {
      const w = mountComposer()
      await record(w)
      recorder().give(500_000)
      await settle()
      expect(has(w, 'recording')).toBe(true)
      recorder().give(500_000)
      await settle()
      expect(has(w, 'preview')).toBe(true)
      expect(recordings.get(HERE)!.file.size).toBeLessThan(LIMIT)
    })
  })

  it('measures its loudness on the device: 64 bytes', async () => {
    const w = mountComposer()
    await record(w)
    await stop(w)
    expect(Array.from(atob(recordings.get(HERE)!.peaks), c => c.charCodeAt(0))).toEqual(Array.from({ length: 64 }, () => 255))
  })

  it('records without a meter as well', async () => {
    vi.stubGlobal('AudioContext', class { constructor() { throw new Error('none left') } })
    const w = mountComposer()
    await record(w)
    await stop(w)
    expect(atob(recordings.get(HERE)!.peaks)).toBe('\0'.repeat(64))
  })

  it('is thrown away with "delete", while it runs and in the preview', async () => {
    const w = mountComposer()
    await record(w)
    await w.get('[data-voice-discard]').trigger('click')
    await settle()
    expect(microphone.open()).toBe(0)
    expect(recordings.size).toBe(0)
    expect(field(w).style.display).toBe('')
    const revoked = vi.spyOn(URL, 'revokeObjectURL')
    await record(w)
    await stop(w)
    await w.get('[data-voice-discard]').trigger('click')
    expect(recordings.size).toBe(0)
    expect(revoked).toHaveBeenCalledOnce()
    expect(has(w, 'record')).toBe(true)
  })

  it('keeps what is there when the recorder never says its last word', async () => {
    const w = mountComposer()
    await record(w)
    recorder().give(900)
    FakeRecorder.mute = true
    await stop(w)
    expect(has(w, 'preview')).toBe(false)
    expect(microphone.open()).toBe(0)
    await vi.advanceTimersByTimeAsync(LAST_SLICE_MS)
    expect(has(w, 'preview')).toBe(true)
  })
})

// Every way out closes the microphone; all but "delete" and signing out keep the recording where it was made.
describe('the microphone closes and the recording is kept', () => {
  it.each<[string, (w: Shown) => unknown]>([
    ['with "stop"', w => stop(w)],
    ['when the page is hidden', () => hide(true)],
    ['when the member joins a Talk', () => { useVoiceStore().currentChannelId = 'lounge' }],
    ['when another channel is opened', () => openChannel(fixtureId(6), 'other')],
    ['when no channel is open any more', () => { useChatStore().activeChannel = null }],
    ['when the composer goes away', w => w.unmount()],
    ['when the microphone is unplugged', () => microphone.tracks[0]!.onended!()],
    ['when the recorder fails', () => recorder().onerror!()],
    ['when the recorder stops on its own', () => { const r = recorder(); r.state = 'inactive'; r.onstop!() }]
  ])('%s', async (_, leave) => {
    const w = mountComposer()
    await record(w)
    recorder().give(900)
    expect(microphone.open()).toBe(1)
    const left = leave(w)
    // At once, in the same turn: the Talk that is joined asks for the microphone right after.
    expect(microphone.open()).toBe(0)
    await left
    await settle()
    expect(recordings.get(HERE)?.file.size).toBeGreaterThan(800)
    expectNothingSent()
  })

  it('and shows it again when its channel is opened again', async () => {
    const w = mountComposer()
    await record(w)
    openChannel(fixtureId(6), 'other')
    await settle()
    expect(has(w, 'preview')).toBe(false)
    expect(has(w, 'record')).toBe(true)
    openChannel()
    await settle()
    expect(has(w, 'preview')).toBe(true)
  })

  it('and a recording started elsewhere on the page ends the first one, which loses nothing', async () => {
    const first = mountComposer()
    await record(first)
    recorder().give(900)
    openChannel(fixtureId(6), 'other')
    const second = mountComposer()
    await record(second)
    expect(recordings.get(HERE)?.file.size).toBe(1400)
    expect(microphone.open()).toBe(1)
  })

  it('and signing out throws everything away, even what is still ending', async () => {
    const w = mountComposer()
    await record(w)
    recorder().give(900)
    FakeRecorder.mute = true
    openChannel(fixtureId(6), 'other')
    await record(w, 0)
    expect(microphone.open()).toBe(1)
    useChatStore().resetCommunityState()
    await vi.advanceTimersByTimeAsync(LAST_SLICE_MS + 100)
    expect(recordings.size).toBe(0)
    expect(microphone.open()).toBe(0)
  })
})

describe('while the browser asks for the microphone', () => {
  let grant!: () => void
  beforeEach(() => {
    const track = { stopped: false, stop() { this.stopped = true }, onended: null }
    const answer = new Promise<never>(resolve => {
      grant = () => { microphone.tracks.push(track); resolve({ getTracks: () => [track], getAudioTracks: () => [track] } as never) }
    })
    microphone.answer = () => answer
  })

  it('the composer stays as it is and the button says it is busy', async () => {
    const w = mountComposer()
    await record(w)
    expect(has(w, 'recording')).toBe(false)
    expect(w.get('[data-voice-record]').attributes('aria-busy')).toBe('true')
    grant()
    await settle()
    expect(has(w, 'recording')).toBe(true)
  })

  it('one tap asks once: its click is not a second press', async () => {
    const w = mountComposer()
    await ready()
    await w.get('[data-voice-record]').trigger('pointerdown', { button: 0, isPrimary: true })
    window.dispatchEvent(new Event('pointerup'))
    await w.get('[data-voice-record]').trigger('click')
    expect(microphone.asked).toHaveBeenCalledOnce()
  })

  it('nor is the click of a finger that stayed down while the browser asked', async () => {
    const w = mountComposer()
    await ready()
    await w.get('[data-voice-record]').trigger('pointerdown', { button: 0, isPrimary: true })
    await vi.advanceTimersByTimeAsync(2000)
    window.dispatchEvent(new Event('pointerup'))
    await w.get('[data-voice-record]').trigger('click')
    expect(microphone.asked).toHaveBeenCalledOnce()
  })

  it('a second press asks again, for a browser whose question got lost', async () => {
    const w = mountComposer()
    await record(w)
    await w.get('[data-voice-record]').trigger('click')
    expect(microphone.asked).toHaveBeenCalledTimes(2)
  })

  it('letting go of the button does not give it up: the finger is needed for "allow"', async () => {
    const w = mountComposer()
    await ready()
    await w.get('[data-voice-record]').trigger('pointerdown', { button: 0, isPrimary: true })
    await vi.advanceTimersByTimeAsync(3000)
    window.dispatchEvent(new Event('pointerup'))
    grant()
    await settle()
    expect(has(w, 'recording')).toBe(true)
  })

  it.each<[string, (w: Shown) => void]>([
    ['another channel', () => openChannel(fixtureId(6), 'other')],
    ['a Talk', () => { useVoiceStore().currentChannelId = 'lounge' }],
    ['no composer', w => w.unmount()],
    ['a hidden page', () => hide(true)],
    ['signing out', () => clearRecordings()]
  ])('a microphone that comes too late closes at once: %s', async (_, leave) => {
    const w = mountComposer()
    await record(w)
    leave(w)
    grant()
    await settle()
    expect(microphone.tracks).toHaveLength(1)
    expect(microphone.open()).toBe(0)
    expect(FakeRecorder.made).toHaveLength(0)
    expect(recordings.size).toBe(0)
  })
})

describe('when there is no recording to be had', () => {
  it.each([
    ['NotAllowedError', 'The microphone is blocked. Allow it in your browser’s settings.'],
    ['NotFoundError', 'No microphone found. Connect one and try again.'],
    ['NotReadableError', 'Another app is using the microphone. Close it and try again.']
  ])('says why (%s), can be closed, and the button asks again', async (name, sentence) => {
    microphone.answer = () => Promise.reject(new DOMException('', name))
    const w = mountComposer()
    await record(w)
    expect(text(w, 'problem')).toBe(sentence)
    expect(w.get('[data-voice-problem]').attributes('role')).toBe('alert')
    expect(field(w).style.display).toBe('')
    await w.get('[data-voice-problem] button').trigger('click')
    expect(has(w, 'problem')).toBe(false)
    microphone.answer = null
    await record(w)
    expect(has(w, 'recording')).toBe(true)
  })

  it('names the settings of the computer in the desktop app, which has none of a browser', async () => {
    vi.spyOn(platform, 'isTrustedDesktop').mockReturnValue(true)
    microphone.answer = () => Promise.reject(new DOMException('', 'NotAllowedError'))
    const w = mountComposer()
    await record(w)
    expect(text(w, 'problem')).toBe('The microphone is blocked. Allow it for the app in your computer’s settings.')
    vi.restoreAllMocks()
  })

  it('closes the microphone when the recorder cannot start', async () => {
    FakeRecorder.refusal = new DOMException('', 'NotSupportedError')
    const w = mountComposer()
    await record(w)
    expect(text(w, 'problem')).toBe('Couldn’t start recording. Try again.')
    expect(microphone.open()).toBe(0)
  })

  it('says so when the recording holds nothing', async () => {
    FakeRecorder.lastSlice = 0
    const w = mountComposer()
    await record(w)
    await stop(w)
    expect(has(w, 'preview')).toBe(false)
    expect(text(w, 'problem')).toBe('Nothing was recorded. Try again.')
  })

  it('does not record in a Talk and says why; the note goes with the Talk', async () => {
    const voice = useVoiceStore()
    voice.currentChannelId = 'lounge'
    const w = mountComposer()
    expect(w.get('[data-voice-record]').attributes('aria-disabled')).toBe('true')
    await record(w)
    expect(microphone.asked).not.toHaveBeenCalled()
    expect(text(w, 'problem')).toBe('You are in a Talk. Leave it to record a voice message.')
    voice.currentChannelId = null
    await settle()
    expect(has(w, 'problem')).toBe(false)
  })

  it('does not carry a note into another channel', async () => {
    microphone.answer = () => Promise.reject(new DOMException('', 'NotAllowedError'))
    const w = mountComposer()
    await record(w)
    openChannel(fixtureId(6), 'other')
    await settle()
    expect(has(w, 'problem')).toBe(false)
  })
})
