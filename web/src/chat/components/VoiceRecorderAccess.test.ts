import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { setLocale } from '../../i18n'
import { useVoiceStore } from '../../stores/voice'
import { fixtureId } from '../../test-fixtures.fixture'
import { clearRecordings } from '../composables/voiceCapture'
import { recordings } from '../composables/voiceRecordings'
import { FakeAudio, voiceAttachment } from '../../shared/voiceMessage.fixture'
import { installMicrophone, microphone, mountComposer, openChannel, ready, record, removeMicrophone, settle, stop } from '../voiceRecorder.fixture'
import MessageAttachments from './MessageAttachments.vue'

const compact = vi.hoisted(() => ({ value: false }))
vi.mock('../../shared/composables/useCompactLayout', async () => {
  const { ref } = await import('vue')
  return { useCompactLayout: () => ({ isCompact: ref(compact.value), navOpen: ref(false), openNav: () => undefined, closeNav: () => undefined }) }
})

enableAutoUnmount(afterEach)

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  clearRecordings()
  installMicrophone()
  FakeAudio.made = []
  vi.stubGlobal('Audio', FakeAudio)
  compact.value = false
  openChannel()
})
afterEach(() => {
  clearRecordings()
  vi.restoreAllMocks()
  removeMicrophone()
})

type Shown = ReturnType<typeof mountComposer>
const status = (w: Shown) => w.get('[data-voice-status]').text()
const focused = () => document.activeElement?.getAttributeNames().find(name => name.startsWith('data-voice'))

describe('what a screen reader hears', () => {
  it('is the start, each full minute, the last thirty seconds and the length, never the running clock', async () => {
    const w = mountComposer()
    expect(status(w)).toBe('')
    const said: string[] = []
    const listen = new MutationObserver(() => { if (said.at(-1) !== status(w)) said.push(status(w)) })
    listen.observe(w.get('[data-voice-status]').element, { childList: true, characterData: true, subtree: true })
    await record(w, 300_000)
    listen.disconnect()
    expect(said).toEqual([
      'Recording.', '1 minute recorded.', '2 minutes recorded.', '3 minutes recorded.', '4 minutes recorded.',
      '30 seconds left. Then the recording stops and you can listen to it.', 'Recording stopped: 5 minutes. Not sent yet.'
    ])
  })

  it('has a name for every button and the place in the recording in words', async () => {
    const w = mountComposer()
    await record(w, 42_000)
    expect(w.findAll('[data-voice-recording] button').map(b => b.attributes('aria-label'))).toEqual(['Delete the recording', 'Stop recording'])
    await stop(w)
    expect(w.findAll('[data-voice-preview] button').map(b => b.attributes('aria-label'))).toEqual(['Listen to the recording', 'Delete the recording', 'Send'])
    const slider = w.get('[data-voice-preview] input[type="range"]')
    expect(slider.attributes('aria-label')).toBe('Position in the recording')
    await slider.trigger('keydown', { key: 'ArrowRight' })
    expect(slider.attributes('aria-valuetext')).toBe('5 seconds of 42 seconds')
  })
})

describe('the keyboard', () => {
  it('lands on "stop", then on "listen" and not on "send", then on the microphone again', async () => {
    const w = mountComposer()
    w.get<HTMLElement>('[data-voice-record]').element.focus()
    await record(w)
    expect(focused()).toBe('data-voice-stop')
    await stop(w)
    expect(focused()).toBe('data-voice-listen')
    await w.get('[data-voice-discard]').trigger('click')
    await settle()
    expect(focused()).toBe('data-voice-record')
  })

  it('is left where it is when the member is writing somewhere else', async () => {
    const w = mountComposer()
    await record(w)
    const elsewhere = document.body.appendChild(document.createElement('input'))
    elsewhere.focus()
    await stop(w)
    expect(document.activeElement).toBe(elsewhere)
    elsewhere.remove()
  })

  it('does not press the next button with an Enter that is held down', async () => {
    const w = mountComposer()
    await record(w)
    const press = (repeat: boolean) => {
      const e = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
      w.get('[data-voice-stop]').element.dispatchEvent(e)
      return e.defaultPrevented
    }
    expect(press(true)).toBe(true)
    expect(press(false)).toBe(false)
  })
})

describe('the preview', () => {
  async function preview() {
    const w = mountComposer()
    await record(w, 42_000)
    await stop(w)
    return w
  }

  it('plays the recording from the device, jumps in it and stops with it', async () => {
    const w = await preview()
    await w.get('[data-voice-listen]').trigger('click')
    const audio = FakeAudio.made[0]!
    expect(audio.src).toBe(recordings.get(fixtureId(5))!.url)
    audio.arrive()
    audio.at(21)
    await settle()
    expect(w.get('[data-voice-listen]').attributes('aria-label')).toBe('Pause the recording')
    expect(w.get('[data-voice-time]').text()).toBe('0:21')
    expect(w.findAll('[data-played]')).toHaveLength(14)
    const slider = w.get<HTMLInputElement>('[data-voice-preview] input[type="range"]')
    for (const [key, at] of [['PageUp', 26], ['ArrowLeft', 21], ['End', 42], ['Home', 0]] as const) {
      await slider.trigger('keydown', { key })
      expect(audio.currentTime).toBe(at)
    }
    await slider.trigger('keydown', { key: 'ArrowRight', ctrlKey: true })
    await slider.trigger('keydown', { key: 'a' })
    expect(audio.currentTime).toBe(0)
    await slider.setValue(30)
    expect(audio.currentTime).toBe(30)
    await w.get('[data-voice-discard]').trigger('click')
    expect(audio.paused).toBe(true)
  })

  it('falls silent when the member joins a Talk, where the others would hear it', async () => {
    const w = await preview()
    await w.get('[data-voice-listen]').trigger('click')
    const audio = FakeAudio.made[0]!
    audio.arrive()
    expect(audio.paused).toBe(false)
    useVoiceStore().currentChannelId = 'lounge'
    await settle()
    expect(audio.paused).toBe(true)
    expect(w.find('[data-voice-preview]').exists()).toBe(true)
  })

  it('says when it cannot be played; it can still be sent', async () => {
    const w = await preview()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('blob'))))
    await w.get('[data-voice-listen]').trigger('click')
    FakeAudio.made[0]!.fire('error')
    await settle()
    expect(w.get('[data-voice-line]').text()).toBe('Couldn’t play the recording.')
    expect(w.get('[data-voice-send]').attributes('disabled')).toBeUndefined()
  })
})

it('a voice message that plays falls silent when a recording starts, so that it is not recorded', async () => {
  const chat = mount(MessageAttachments, { props: { attachments: [voiceAttachment()] } })
  await chat.get('[data-voice-play]').trigger('click')
  const audio = FakeAudio.made[0]!
  audio.arrive()
  const w = mountComposer()
  await ready()
  expect(audio.paused).toBe(false)
  await w.get('[data-voice-record]').trigger('click')
  expect(audio.paused).toBe(true)
  await settle()
  expect(microphone.open()).toBe(1)
})

describe('on an iPhone that cannot record', () => {
  const ios = (version: string) => vi.spyOn(navigator, 'userAgent', 'get')
    .mockReturnValue(`Mozilla/5.0 (iPhone; CPU iPhone OS ${version} like Mac OS X) AppleWebKit/605.1.15 Safari/604.1`)

  async function menu(w: Shown) {
    await w.get('[data-testid="composer-plus"]').trigger('click')
    await settle()
    return [...document.body.querySelectorAll('[role="menuitem"]')].map(el => el.textContent?.trim())
  }
  const SENTENCE = 'Recording voice messages needs iOS 18.4 or newer.'

  beforeEach(() => {
    compact.value = true
    vi.stubGlobal('MediaRecorder', { isTypeSupported: () => false })
  })

  it('has the reason in the "+" menu, as a sentence that is read and does nothing', async () => {
    ios('17_6_1')
    const w = mountComposer()
    expect(w.find('[data-voice-record]').exists()).toBe(false)
    expect((await menu(w)).at(-1)).toBe(SENTENCE)
    const row = [...document.body.querySelectorAll('[role="menuitem"]')].at(-1)!
    expect(row.getAttribute('aria-disabled')).toBe('true')
    expect(row.hasAttribute('disabled')).toBe(false)
    expect(row.querySelector('span span')?.className).toContain('text-wrap')
  })

  it('says nothing of it on a newer iPhone, or to a member who may not attach files', async () => {
    ios('18_4')
    expect(await menu(mountComposer())).not.toContain(SENTENCE)
    document.body.innerHTML = ''
    ios('17_6_1')
    expect(await menu(mountComposer({ canAttach: false }))).not.toContain(SENTENCE)
  })
})
