import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import MessageAttachments from './MessageAttachments.vue'
import VoiceMessage from '../../shared/components/VoiceMessage.vue'
import { STALL_MS } from '../../shared/composables/useVoicePlayer'
import { voiceFile } from '../../shared/lib/voiceMessage'
import { FakeAudio, voiceAttachment } from '../../shared/voiceMessage.fixture'
import { setLocale } from '../../i18n'
import { resetMediaStatus } from '../../shared/lib/mediaStatus'
import { fixtureId } from '../../test-fixtures.fixture'
import { useVoiceStore } from '../../stores/voice'
import type { MediaAttachment } from '../../types/domain'

enableAutoUnmount(afterEach)

const answer = (status: number) => vi.fn(() => Promise.resolve(new Response('', { status })))

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  resetMediaStatus()
  FakeAudio.made = []
  vi.stubGlobal('Audio', FakeAudio)
  vi.stubGlobal('fetch', answer(503))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const show = (...attachments: MediaAttachment[]) => mount(MessageAttachments, { props: { attachments } })
type Shown = ReturnType<typeof show>
const playButton = (w: Shown, i = 0) => w.findAll('[data-voice-play]')[i]!
const label = (w: Shown, i = 0) => playButton(w, i).attributes('aria-label')
const time = (w: Shown) => w.get('[data-voice-time]').text()
const slider = (w: Shown) => w.get<HTMLInputElement>('input[type="range"]')
const audio = (i = 0) => FakeAudio.made[i]!

/** Taps play and lets the file arrive. */
async function start(w: Shown, i = 0, el = i) {
  await playButton(w, i).trigger('click')
  audio(el).arrive()
  await flushPromises()
}

describe('a voice message in a message', () => {
  it('is a player, and a file without the two fields stays a file box', () => {
    const song = voiceAttachment({ id: fixtureId(61), original_filename: 'song.m4a' })
    delete song.voice_ms
    delete song.voice_peaks
    const w = show(voiceAttachment(), song)
    expect(w.findAll('[data-voice-message]')).toHaveLength(1)
    expect(w.get('[data-attachment="voice"]').text()).not.toContain('voice-message.m4a')
    expect(w.get('[data-attachment="file"]').get('a').text()).toBe('song.m4a')
    expect(w.get('[data-voice-message]').attributes('aria-label')).toBe('Voice message, 42 seconds')
  })

  it('never turns an image or video into a voice player even with voice fields', () => {
    const image = voiceAttachment({ id: fixtureId(61), mime_type: 'image/png', original_filename: 'pic.png' })
    const video = voiceAttachment({ id: fixtureId(62), mime_type: 'video/mp4', original_filename: 'clip.mp4' })
    const w = show(image, video)
    expect(w.findAll('[data-voice-message]')).toHaveLength(0)
    expect(w.find('[data-attachment="image"]').exists()).toBe(true)
    expect(w.find('[data-attachment="video"]').exists()).toBe(true)
  })

  it('asks for the file on the first tap and not before', async () => {
    const w = show(voiceAttachment())
    await slider(w).trigger('keydown', { key: 'ArrowRight' })
    await w.get('[data-voice-speed]').trigger('click')
    expect(FakeAudio.made).toHaveLength(0)
    expect(w.find('audio').exists()).toBe(false)
    await playButton(w).trigger('click')
    expect(audio().src).toBe(`/api/media/${fixtureId(60)}`)
    expect(audio().paused).toBe(false)
  })

  it('plays and pauses, and shows the length at rest and the place while it runs', async () => {
    const w = show(voiceAttachment())
    expect(time(w)).toBe('0:42')
    await start(w)
    expect(label(w)).toBe('Pause voice message')
    audio().at(17.4)
    await flushPromises()
    expect(time(w)).toBe('0:17')
    expect(w.findAll('[data-played]')).toHaveLength(12)
    await playButton(w).trigger('click')
    expect(audio().paused).toBe(true)
    expect(label(w)).toBe('Play voice message')
    expect(time(w)).toBe('0:17')
  })

  it('starts over after it ended, lets go of the file, and ignores a late ended tick', async () => {
    const w = show(voiceAttachment())
    await start(w)
    audio().at(42)
    audio().ended = true
    audio().at(3.6)
    await flushPromises()
    expect(time(w)).toBe('0:42')
    audio().finish()
    await flushPromises()
    expect(label(w)).toBe('Play voice message')
    expect(time(w)).toBe('0:42')
    expect(w.findAll('[data-played]')).toHaveLength(0)
    expect(audio().src).toBe('')
    await start(w, 0, 0)
    expect(label(w)).toBe('Pause voice message')
  })

  it('follows the real file length when it is longer than voice_ms', async () => {
    const w = show(voiceAttachment({ voice_ms: 2_000 }))
    expect(time(w)).toBe('0:02')
    await playButton(w).trigger('click')
    audio().duration = 8
    audio().arrive()
    audio().at(5)
    await flushPromises()
    expect(time(w)).toBe('0:05')
    await slider(w).trigger('keydown', { key: 'ArrowRight' })
    expect(Number(slider(w).element.value)).toBe(8)
  })

  it('is one slider that steps 5 seconds and says the place', async () => {
    const w = show(voiceAttachment())
    expect(w.findAll('input[type="range"]')).toHaveLength(1)
    expect(slider(w).attributes('aria-label')).toBe('Position in the voice message')
    const press = async (key: string) => {
      await slider(w).trigger('keydown', { key })
      return Number(slider(w).element.value)
    }
    expect(await press('ArrowRight')).toBe(5)
    expect(await press('ArrowUp')).toBe(10)
    expect(await press('ArrowLeft')).toBe(5)
    expect(await press('ArrowDown')).toBe(0)
    expect(await press('ArrowLeft')).toBe(0)
    expect(await press('End')).toBe(42)
    expect(await press('PageUp')).toBe(42)
    expect(await press('PageDown')).toBe(37)
    expect(await press('Home')).toBe(0)
    expect(await press('PageUp')).toBe(5)
    expect(slider(w).attributes('aria-valuetext')).toBe('5 seconds of 42 seconds')
  })

  it('leaves a shortcut of the browser to the browser', () => {
    const w = show(voiceAttachment())
    const event = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, cancelable: true })
    slider(w).element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    const other = new KeyboardEvent('keydown', { key: 'a', cancelable: true })
    slider(w).element.dispatchEvent(other)
    expect(other.defaultPrevented).toBe(false)
    expect(time(w)).toBe('0:42')
  })

  it('jumps where it is tapped, also before the file was there', async () => {
    const w = show(voiceAttachment())
    await slider(w).setValue('20')
    expect(time(w)).toBe('0:20')
    await playButton(w).trigger('click')
    // Nothing has arrived: the element's own zero must not undo the jump.
    audio().fire('timeupdate')
    audio().arrive()
    expect(audio().currentTime).toBe(20)
    await slider(w).setValue('30')
    expect(audio().currentTime).toBe(30)
  })

  it('goes through the speeds 1, 1.5 and 2', async () => {
    const w = show(voiceAttachment())
    const speed = w.get('[data-voice-speed]')
    expect(speed.text()).toBe('1×')
    await speed.trigger('click')
    await start(w)
    expect([speed.text(), audio().playbackRate]).toEqual(['1.5×', 1.5])
    await speed.trigger('click')
    expect([speed.text(), audio().playbackRate, speed.attributes('aria-label')]).toEqual(['2×', 2, 'Speed 2×'])
    await speed.trigger('click')
    expect([speed.text(), audio().playbackRate]).toEqual(['1×', 1])
  })

  it('writes the speed the German way', async () => {
    setLocale('de')
    const w = show(voiceAttachment())
    await w.get('[data-voice-speed]').trigger('click')
    expect(w.get('[data-voice-speed]').text()).toBe('1,5×')
    expect(label(w)).toBe('Sprachnachricht abspielen')
  })

  it('plays one at a time', async () => {
    const w = show(voiceAttachment(), voiceAttachment({ id: fixtureId(62) }))
    await start(w, 0)
    await start(w, 1)
    expect(audio(0).paused).toBe(true)
    expect([label(w, 0), label(w, 1)]).toEqual(['Play voice message', 'Pause voice message'])
  })

  it('also stops the other when a headset key starts one again', async () => {
    const w = show(voiceAttachment(), voiceAttachment({ id: fixtureId(62) }))
    await start(w, 0)
    await start(w, 1)
    await audio(0).play()
    audio(0).fire('play')
    expect(audio(1).paused).toBe(true)
  })

  it('is paused by joining a Talk, also while still loading', async () => {
    const w = show(voiceAttachment(), voiceAttachment({ id: fixtureId(62) }))
    const voice = useVoiceStore()
    await start(w, 0)
    voice.currentChannelId = fixtureId(70)
    await flushPromises()
    expect(audio(0).paused).toBe(true)
    expect(label(w, 0)).toBe('Play voice message')

    voice.currentChannelId = null
    await flushPromises()
    await playButton(w, 1).trigger('click')
    voice.currentChannelId = fixtureId(70)
    await flushPromises()
    expect(audio(1).paused).toBe(true)
    expect(audio(1).src).toBe('')
    expect(label(w, 1)).toBe('Play voice message')
  })

  it('starts in a Talk by a tap only', async () => {
    useVoiceStore().currentChannelId = fixtureId(70)
    const w = show(voiceAttachment())
    await start(w)
    expect(audio().paused).toBe(false)
    await playButton(w).trigger('click')
    // A headset or lock screen key.
    await audio().play()
    audio().fire('play')
    expect(audio().paused).toBe(true)
  })

  it('stays paused when the element’s own events arrive late', async () => {
    const w = show(voiceAttachment())
    await start(w)
    await playButton(w).trigger('click')
    await playButton(w).trigger('click')
    // The "pause" of the first tap arrives after the second.
    audio().fire('pause')
    await flushPromises()
    expect(label(w)).toBe('Pause voice message')
    await playButton(w).trigger('click')
    audio().fire('play')
    useVoiceStore().currentChannelId = fixtureId(70)
    await flushPromises()
    await audio().play()
    audio().fire('play')
    expect(audio().paused).toBe(true)
  })

  it('does not take over from another when a stopped one reports its start late', async () => {
    const w = show(voiceAttachment(), voiceAttachment({ id: fixtureId(62) }))
    await playButton(w, 0).trigger('click')
    await playButton(w, 0).trigger('click')
    await start(w, 1)
    audio(0).fire('play')
    await flushPromises()
    expect(audio(1).paused).toBe(false)
  })

  it('stays paused when playing is reported late', async () => {
    const w = show(voiceAttachment())
    await start(w)
    await playButton(w).trigger('click')
    audio().fire('playing')
    await flushPromises()
    expect(label(w)).toBe('Play voice message')
    expect(audio().paused).toBe(true)
  })

  it('shows it is paused when something outside stopped it', async () => {
    const w = show(voiceAttachment())
    await start(w)
    audio().pause()
    audio().fire('pause')
    await flushPromises()
    expect(label(w)).toBe('Play voice message')
  })

  it('falls silent and lets go of the file when the message leaves the screen', async () => {
    const w = show(voiceAttachment())
    await start(w)
    w.unmount()
    expect(audio().paused).toBe(true)
    expect(audio().src).toBe('')
  })
})

describe('loading', () => {
  it('shows that it loads and can be stopped', async () => {
    const w = show(voiceAttachment())
    await playButton(w).trigger('click')
    expect(playButton(w).attributes('aria-busy')).toBe('true')
    // Not "0:00" while nothing sounds yet.
    expect(time(w)).toBe('0:42')
    await playButton(w).trigger('click')
    expect(playButton(w).attributes('aria-busy')).toBeUndefined()
    expect(audio().src).toBe('')
    audio().fire('error')
    await flushPromises()
    expect(w.text()).not.toContain('Couldn’t load')
    await start(w, 0, 0)
    expect(label(w)).toBe('Pause voice message')
  })

  it('gives up when nothing arrives', async () => {
    vi.useFakeTimers()
    const w = show(voiceAttachment())
    await playButton(w).trigger('click')
    await vi.advanceTimersByTimeAsync(STALL_MS - 1)
    audio().fire('progress')
    await vi.advanceTimersByTimeAsync(STALL_MS - 1)
    expect(w.text()).not.toContain('Couldn’t load')
    await vi.advanceTimersByTimeAsync(1)
    expect(w.get('[role="status"]').text()).toBe('Couldn’t load the voice message.')
  })

  it('gives up on a playing one only when it waits', async () => {
    vi.useFakeTimers()
    const w = show(voiceAttachment())
    await start(w)
    audio().fire('progress')
    await vi.advanceTimersByTimeAsync(STALL_MS * 3)
    expect(label(w)).toBe('Pause voice message')
    audio().fire('waiting')
    await vi.advanceTimersByTimeAsync(STALL_MS)
    expect(w.text()).toContain('Couldn’t load the voice message.')
  })

  it('says that a file could not be loaded and tries again at the same place', async () => {
    const w = show(voiceAttachment())
    await slider(w).setValue('12')
    await playButton(w).trigger('click')
    audio().fire('error')
    await flushPromises()
    expect(w.get('[role="status"]').text()).toBe('Couldn’t load the voice message.')
    await w.get('[data-voice-retry]').trigger('click')
    expect(audio().src).toBe(`/api/media/${fixtureId(60)}`)
    audio().arrive()
    await flushPromises()
    expect(audio().currentTime).toBe(12)
    expect(w.text()).not.toContain('Couldn’t load')
  })

  it('does not call an aborted start a failure', async () => {
    vi.stubGlobal('Audio', class extends FakeAudio {
      override play() {
        this.refusal = new DOMException('', 'AbortError')
        return super.play()
      }
    })
    const w = show(voiceAttachment())
    await playButton(w).trigger('click')
    await flushPromises()
    expect(label(w)).toBe('Play voice message')
    expect(w.text()).not.toContain('Couldn’t load')
    expect(w.find('[data-voice-retry]').exists()).toBe(false)
  })

  it('ignores a late AbortError from an earlier start when switched A, B, A', async () => {
    let rejectFirst: ((err: unknown) => void) | undefined
    vi.stubGlobal('Audio', class extends FakeAudio {
      override play() {
        if (this === FakeAudio.made[0] && !rejectFirst) {
          this.paused = false
          return new Promise<void>((_, reject) => { rejectFirst = reject })
        }
        return super.play()
      }
    })
    const w = show(voiceAttachment(), voiceAttachment({ id: fixtureId(62) }))
    await playButton(w, 0).trigger('click')
    await playButton(w, 1).trigger('click')
    await playButton(w, 0).trigger('click')
    rejectFirst?.(new DOMException('', 'AbortError'))
    await flushPromises()
    expect(audio(0).paused).toBe(false)
    expect(audio(0).src).toBe(`/api/media/${fixtureId(60)}`)
    expect(playButton(w, 0).attributes('aria-busy')).toBe('true')
  })

  it('ignores an error event on a player that is already paused', async () => {
    const w = show(voiceAttachment())
    await start(w)
    await playButton(w).trigger('click')
    expect(audio().src).not.toBe('')
    audio().fire('error')
    await flushPromises()
    expect(w.text()).not.toContain('Couldn’t load')
    expect(w.find('[data-voice-retry]').exists()).toBe(false)
    expect(label(w)).toBe('Play voice message')
  })

  it('does not overwrite a running retry when an older 410 check finishes late', async () => {
    let resolveCheck: ((r: Response) => void) | undefined
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { resolveCheck = resolve })))
    const w = show(voiceAttachment())
    await playButton(w).trigger('click')
    audio().fire('error')
    await flushPromises()
    expect(w.find('[data-voice-retry]').exists()).toBe(true)
    await w.get('[data-voice-retry]').trigger('click')
    audio().arrive()
    resolveCheck?.(new Response('', { status: 410 }))
    await flushPromises()
    expect(label(w)).toBe('Pause voice message')
    expect(w.text()).not.toContain('was deleted')
  })

  it('does not start again from a waiting event after it was stopped', async () => {
    const w = show(voiceAttachment())
    await playButton(w).trigger('click')
    await playButton(w).trigger('click')
    audio().fire('waiting')
    await flushPromises()
    expect(playButton(w).attributes('aria-busy')).toBeUndefined()
    expect(label(w)).toBe('Play voice message')
  })

  it('fails when the browser cannot play it, and not when it wants another tap', async () => {
    const w = show(voiceAttachment(), voiceAttachment({ id: fixtureId(62) }))
    await playButton(w, 0).trigger('click')
    audio(0).pause()
    audio(0).refusal = new DOMException('', 'NotSupportedError')
    await playButton(w, 0).trigger('click')
    await playButton(w, 0).trigger('click')
    await flushPromises()
    expect(w.text()).toContain('Couldn’t load')

    await playButton(w, 1).trigger('click')
    await playButton(w, 1).trigger('click')
    audio(1).refusal = new DOMException('', 'NotAllowedError')
    await playButton(w, 1).trigger('click')
    await flushPromises()
    expect(label(w, 1)).toBe('Play voice message')
    expect(w.findAll('[data-voice-retry]')).toHaveLength(1)
  })

  it.each([404, 410])('stands alone without play, bars or retry when loading gets HTTP %i', async (code) => {
    vi.stubGlobal('fetch', answer(code))
    const w = show(voiceAttachment(), voiceAttachment({ id: fixtureId(62), url: `/api/media/${fixtureId(60)}` }))
    await playButton(w, 0).trigger('click')
    audio(0).fire('error')
    await flushPromises()
    const first = w.findAll('[data-voice-message]')[0]!
    expect(first.get('[role="status"]').text()).toBe('This voice message was deleted.')
    expect(first.findAll('button')).toHaveLength(0)
    expect(first.find('input[type="range"]').exists()).toBe(false)

    // Another already-mounted copy skips making an Audio element once known gone.
    await playButton(w, 0).trigger('click')
    await flushPromises()
    expect(FakeAudio.made).toHaveLength(1)
    expect(w.findAll('button')).toHaveLength(0)

    // Remounting the same URL starts gone right away with no controls.
    const remounted = show(voiceAttachment())
    expect(remounted.get('[role="status"]').text()).toBe('This voice message was deleted.')
    expect(remounted.findAll('button')).toHaveLength(0)
    expect(remounted.find('input[type="range"]').exists()).toBe(false)
  })

  it('says so for a file the server marks as deleted, drops it, and cannot be resumed by headset keys', async () => {
    const attachment = voiceAttachment()
    const second = voiceAttachment({ id: fixtureId(62) })
    const w = show(attachment, second)
    await start(w, 0)
    await w.setProps({ attachments: [{ ...attachment, is_deleted: true }, second] })
    expect(audio(0).paused).toBe(true)
    expect(audio(0).src).toBe('')
    const first = w.findAll('[data-voice-message]')[0]!
    expect(first.get('[role="status"]').text()).toBe('This voice message was deleted.')
    expect(first.findAll('button')).toHaveLength(0)
    expect(first.find('input[type="range"]').exists()).toBe(false)

    await start(w, 0, 1)
    await audio(0).play()
    audio(0).fire('play')
    expect(audio(0).paused).toBe(true)
    expect(audio(1).paused).toBe(false)
  })
})

describe('the place under the player', () => {
  it('is empty until something fills it', () => {
    const attachment = voiceAttachment()
    const props = { attachment, voice: voiceFile(attachment)! }
    expect(mount(VoiceMessage, { props }).findAll('button')).toHaveLength(2)
    const filled = mount(VoiceMessage, { props, slots: { default: '<p data-under>later</p>' } })
    expect(filled.get('[data-voice-message]').element.lastElementChild?.hasAttribute('data-under')).toBe(true)
  })
})
