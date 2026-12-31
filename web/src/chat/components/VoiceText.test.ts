import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import MessageAttachments from './MessageAttachments.vue'
import { FakeAudio, voiceAttachment } from '../../shared/voiceMessage.fixture'
import { setLocale } from '../../i18n'
import { ApiError, type ApiOptions } from '../../shared/lib/api'
import { pendingConfirm } from '../../shared/lib/confirm'
import { resetMediaStatus } from '../../shared/lib/mediaStatus'
import { useAuthStore } from '../../stores/auth'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useToastStore } from '../../stores/toast'
import { useVoiceTextStore } from '../../stores/voiceText'
import { fixtureId, messageFixture, userFixture } from '../../test-fixtures.fixture'
import type { MediaAttachment } from '../../types/domain'

const apiMock = vi.fn<(path: string, options?: ApiOptions) => Promise<unknown>>()
vi.mock('../../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../shared/lib/api')>()),
  api: (...args: [path: string, options?: ApiOptions]) => apiMock(...args)
}))

enableAutoUnmount(afterEach)

const AUTHOR = fixtureId(7)
const MEDIA = fixtureId(60)

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  resetMediaStatus()
  apiMock.mockReset()
  apiMock.mockResolvedValue({ state: 'waiting' })
  useServerFeaturesStore().list = ['messages.voice_text']
  useAuthStore().user = userFixture({ id: AUTHOR })
  FakeAudio.made = []
  vi.stubGlobal('Audio', FakeAudio)
})
afterEach(() => { vi.unstubAllGlobals() })

function show(attachment: MediaAttachment = voiceAttachment(), author: string = fixtureId(8)) {
  return mount(MessageAttachments, {
    attachTo: document.body,
    props: { attachments: [attachment], message: messageFixture({ id: fixtureId(5), user_id: author }) }
  })
}
type Shown = ReturnType<typeof show>
const button = (w: Shown) => w.find('[data-voice-text-show]')
const status = (w: Shown) => w.get('[data-voice-text] [role="status"]').text()

async function press(w: Shown) {
  await button(w).trigger('click')
  await flushPromises()
}

async function withText(text: string, author?: string) {
  apiMock.mockResolvedValueOnce({ state: 'done', text })
  const w = show(voiceAttachment(), author)
  await press(w)
  return w
}

describe('"Show text" under a voice message', () => {
  it('is offered only when the community has text for voice messages', () => {
    useServerFeaturesStore().list = []
    expect(show().find('[data-voice-text]').exists()).toBe(false)
    useServerFeaturesStore().list = ['messages.voice_text']
    expect(button(show()).text()).toBe('Show text')
  })

  it('is not offered where no message is named, nor for a removed file', () => {
    expect(mount(MessageAttachments, { props: { attachments: [voiceAttachment()] } }).find('[data-voice-text]').exists()).toBe(false)
    expect(show(voiceAttachment({ is_deleted: true })).find('[data-voice-text]').exists()).toBe(false)
  })

  it('waits with a sentence and no time limit, then shows the text as it came', async () => {
    vi.useFakeTimers()
    const w = show()
    await press(w)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(status(w)).toBe('The text is being written. You can already listen.')
    expect(button(w).exists()).toBe(false)
    useVoiceTextStore().heard({ channel_id: 'c', message_id: fixtureId(5), media_id: MEDIA, state: 'done', text: 'see https://example.com **now** @everyone <b>x</b>' })
    await flushPromises()
    vi.useRealTimers()
    const words = w.get('[data-voice-words]')
    expect(words.text()).toBe('see https://example.com **now** @everyone <b>x</b>')
    expect(words.element.children).toHaveLength(0)
    expect(status(w)).toContain('Written by a program, may contain mistakes.')
  })

  it.each([
    ['none', 'There is no text for this message. Listen to it instead.', false],
    ['later', 'The text couldn’t be made. Listen to the message instead.', true]
  ] as const)('says what "%s" means', async (state, sentence, again) => {
    const w = show()
    await press(w)
    useVoiceTextStore().heard({ channel_id: 'c', message_id: fixtureId(5), media_id: MEDIA, state })
    await flushPromises()
    expect(status(w)).toBe(sentence)
    expect(button(w).exists()).toBe(again)
  })

  it('says why a request was refused and can be pressed again', async () => {
    apiMock.mockRejectedValueOnce(new ApiError(429, 'RATE_LIMITED', 'Two are waiting.'))
    const w = show()
    await press(w)
    expect(status(w)).toBe('Two are waiting.')
    await press(w)
    expect(status(w)).toContain('being written')
  })

  it('loses the text when the file is removed', async () => {
    const w = await withText('words')
    await w.setProps({ attachments: [voiceAttachment({ is_deleted: true })] })
    expect(w.text()).not.toContain('words')
    expect(useVoiceTextStore().entries.size).toBe(0)
  })

  // The server sends voice_text only to who sees the channel: what left the page cannot be kept up to date.
  it('does not bring back a text removed while the reader had lost the channel', async () => {
    const w = await withText('words')
    w.unmount()
    const back = show()
    expect(back.text()).not.toContain('words')
    apiMock.mockResolvedValueOnce({ state: 'none' })
    await press(back)
    expect(status(back)).toBe('There is no text for this message. Listen to it instead.')
  })

  it('does not wait for ever for a text made while the reader had lost the channel', async () => {
    const w = show()
    await press(w)
    w.unmount()
    const back = show()
    apiMock.mockResolvedValueOnce({ state: 'done', text: 'made meanwhile' })
    await press(back)
    expect(back.get('[data-voice-words]').text()).toBe('made meanwhile')
  })

  it('keeps the text while another place still shows the file', async () => {
    const first = await withText('words')
    const second = show()
    first.unmount()
    await flushPromises()
    expect(second.get('[data-voice-words]').text()).toBe('words')
  })

  it('keeps the focus on the message when the button has done its job', async () => {
    const w = show()
    const pressed = button(w).element as HTMLButtonElement
    pressed.focus()
    await press(w)
    expect(document.activeElement).toBe(w.get('[data-voice-text]').element)
  })
})

describe('taking the text away', () => {
  const remove = (w: Shown) => w.find('[data-voice-text-remove]')

  it('is offered to the author of the voice message alone', async () => {
    expect(remove(await withText('a', fixtureId(8))).exists()).toBe(false)
    setActivePinia(createPinia())
    useServerFeaturesStore().list = ['messages.voice_text']
    useAuthStore().user = userFixture({ id: AUTHOR })
    expect(remove(await withText('a', AUTHOR)).text()).toBe('Remove text for everyone')
  })

  it('asks first, saying it is for ever, and does nothing on cancel', async () => {
    const w = await withText('words', AUTHOR)
    await remove(w).trigger('click')
    expect(pendingConfirm.value?.body).toContain('can never be made again')
    pendingConfirm.value?.resolve(false)
    await flushPromises()
    expect(apiMock).toHaveBeenCalledTimes(1)
    expect(w.text()).toContain('words')
  })

  it('removes it and says so', async () => {
    const w = await withText('words', AUTHOR)
    await remove(w).trigger('click')
    apiMock.mockResolvedValueOnce(null)
    pendingConfirm.value?.resolve(true)
    await flushPromises()
    expect(apiMock).toHaveBeenLastCalledWith(`/api/media/${MEDIA}/voice-text`, { method: 'DELETE' })
    expect(status(w)).toBe('You removed the text.')
    expect(button(w).exists()).toBe(false)
  })

  it('keeps the text and says why when the server refuses', async () => {
    const w = await withText('words', AUTHOR)
    await remove(w).trigger('click')
    apiMock.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'The server is busy.'))
    pendingConfirm.value?.resolve(true)
    await flushPromises()
    expect(w.text()).toContain('words')
    expect(useToastStore().toasts.at(-1)?.text).toBe('The server is busy.')
  })
})
