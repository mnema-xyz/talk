import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import VoiceMessage from '../components/VoiceMessage.vue'
import { KEPT_PAUSED } from './useVoicePlayer'
import { FakeAudio, voiceAttachment } from '../voiceMessage.fixture'
import { voiceFile } from '../lib/voiceMessage'
import { setLocale } from '../../i18n'
import { resetMediaStatus } from '../lib/mediaStatus'
import { fixtureId } from '../../test-fixtures.fixture'

enableAutoUnmount(afterEach)

beforeEach(() => {
  setLocale('en')
  resetMediaStatus()
  FakeAudio.made = []
  vi.stubGlobal('Audio', FakeAudio)
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('', { status: 410 }))))
})
afterEach(() => { vi.unstubAllGlobals() })

function show(n = 0, extra: Record<string, unknown> = {}) {
  const attachment = voiceAttachment({ id: fixtureId(100 + n) })
  return mount(VoiceMessage, { attachTo: document.body, props: { attachment, voice: voiceFile(attachment)!, ...extra } })
}
type Shown = ReturnType<typeof show>
const press = (w: Shown) => w.get('[data-voice-play]').trigger('click')
const audio = (i: number) => FakeAudio.made[i]!

async function playAndPause(w: Shown, i: number) {
  await press(w)
  audio(i).arrive()
  await flushPromises()
  await press(w)
}

describe('paused voice messages give their file back', () => {
  it('keeps the file of the last few paused only, and goes on from the same place', async () => {
    const shown = Array.from({ length: KEPT_PAUSED + 2 }, (_, n) => show(n))
    for (const [i, w] of shown.entries()) {
      await press(w)
      audio(i).arrive()
      audio(i).at(7)
      await press(w)
      await flushPromises()
    }
    expect(shown.map((_, i) => audio(i).getAttribute('src') !== null)).toEqual([false, false, true, true, true])
    await press(shown[0]!)
    expect(audio(0).src).toBe(`/api/media/${fixtureId(100)}`)
    audio(0).arrive()
    await flushPromises()
    expect(audio(0).currentTime).toBe(7)
  })

  it('does not count a message that left the page', async () => {
    const shown = Array.from({ length: KEPT_PAUSED + 1 }, (_, n) => show(n))
    for (const [i, w] of shown.slice(0, KEPT_PAUSED).entries()) await playAndPause(w, i)
    shown[KEPT_PAUSED - 1]!.unmount()
    await playAndPause(shown[KEPT_PAUSED]!, KEPT_PAUSED)
    expect(audio(0).getAttribute('src')).not.toBeNull()
  })
})

describe('a Talk', () => {
  it('pauses what plays when the reader joins one', async () => {
    const w = show()
    await press(w)
    await w.setProps({ talk: 'room' })
    expect(audio(0).paused).toBe(true)
  })
})

describe('the focus when the player changes under it', () => {
  it('stays on the message when the file is removed', async () => {
    const w = show()
    ;(w.get('[data-voice-play]').element as HTMLButtonElement).focus()
    await w.setProps({ attachment: { ...voiceAttachment({ id: fixtureId(100) }), is_deleted: true } })
    await flushPromises()
    expect(document.activeElement).toBe(w.element)
  })

  it('stays on the message when "try again" goes', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('', { status: 503 }))))
    const w = show()
    await press(w)
    audio(0).dispatchEvent(new Event('error'))
    await flushPromises()
    const retry = w.get('[data-voice-retry]').element as HTMLButtonElement
    retry.focus()
    await w.get('[data-voice-retry]').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(w.element)
  })

  it('is left alone when it was elsewhere', async () => {
    const elsewhere = document.body.appendChild(document.createElement('input'))
    const w = show()
    elsewhere.focus()
    await w.setProps({ attachment: { ...voiceAttachment({ id: fixtureId(100) }), is_deleted: true } })
    await flushPromises()
    expect(document.activeElement).toBe(elsewhere)
    elsewhere.remove()
  })
})
