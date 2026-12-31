import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { setLocale } from '../../i18n'
import { messageFixture } from '../../test-fixtures.fixture'
import type { XhrReply } from '../../shared/lib/xhrUpload'
import { SWAP_MS } from '../composables/useSwapGuard'
import { clearRecordings } from '../composables/voiceCapture'
import { recordings } from '../composables/voiceRecordings'
import { RECORDING_LIMIT_MS } from '../lib/voiceRecording'
import { FakeRecorder, installMicrophone, microphone, mountComposer, openChannel, ready, record, removeMicrophone, settle, stop } from '../voiceRecorder.fixture'

// "Stop", "send", "delete", the microphone and the tools of the field lie in each
// other's place one after the other. A press meant for one never reaches the next.
const { upload } = vi.hoisted(() => ({ upload: vi.fn<() => Promise<XhrReply>>() }))
vi.mock('../../shared/lib/xhrUpload', () => ({ xhrUpload: upload }))

enableAutoUnmount(afterEach)

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  clearRecordings()
  installMicrophone()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(null, { status: 204 })))
  upload.mockReset()
  upload.mockImplementation(async () => ({ status: 201, body: messageFixture(), sessionState: null }))
  openChannel()
})
afterEach(() => { clearRecordings(); removeMicrophone() })

type Shown = ReturnType<typeof mountComposer>
const button = (w: Shown, part: string) => w.get(`[data-voice-${part}]`)
const has = (w: Shown, part: string) => w.find(`[data-voice-${part}]`).exists()

/** A press as a mouse or a finger makes it. */
async function press(w: Shown, part: string) {
  await button(w, part).trigger('pointerdown', { button: 0, isPrimary: true })
  window.dispatchEvent(new Event('pointerup'))
  if (has(w, part)) await button(w, part).trigger('click')
  await settle()
}
const looksReady = (w: Shown, part: string) => !button(w, part).element.closest('[class*="[&_button]:opacity-50"]') && !button(w, part).classes().includes('opacity-50')

async function preview() {
  const w = mountComposer()
  await record(w)
  await stop(w)
  return w
}

describe('the rest of a double click', () => {
  it.each([60, 100, 200, 300, 450])('on "stop" sends nothing (%i ms apart)', async gap => {
    const w = mountComposer()
    await record(w)
    await press(w, 'stop')
    await vi.advanceTimersByTimeAsync(gap)
    await press(w, 'send')
    expect(upload).not.toHaveBeenCalled()
    expect(has(w, 'preview')).toBe(true)
  })

  it.each([60, 200, 450])('on "send" or "delete" opens no microphone (%i ms apart)', async gap => {
    for (const part of ['send', 'discard']) {
      const w = await preview()
      microphone.asked.mockClear()
      await press(w, part)
      expect(has(w, 'preview')).toBe(false)
      await vi.advanceTimersByTimeAsync(gap)
      await press(w, 'record')
      expect(microphone.asked).not.toHaveBeenCalled()
      w.unmount()
    }
    expect(upload).toHaveBeenCalledOnce()
  })

  it('on "delete" does not press the tool of the field that lies there', async () => {
    const w = mountComposer()
    await record(w)
    await press(w, 'discard')
    const choose = vi.spyOn(w.get('input[type="file"]').element as HTMLInputElement, 'click').mockImplementation(() => undefined)
    await vi.advanceTimersByTimeAsync(300)
    await w.get('[data-testid="composer-plus"]').trigger('click')
    expect(choose).not.toHaveBeenCalled()
    await ready()
    await w.get('[data-testid="composer-plus"]').trigger('click')
    expect(choose).toHaveBeenCalledOnce()
  })

  it('on the microphone does not stop what the first click started', async () => {
    const w = mountComposer()
    await ready()
    await press(w, 'record')
    await vi.advanceTimersByTimeAsync(300)
    await press(w, 'stop')
    expect(has(w, 'recording')).toBe(true)
    expect(microphone.asked).toHaveBeenCalledOnce()
  })

  it('on the send button of a text opens no microphone', async () => {
    const w = mountComposer()
    await ready()
    await w.setProps({ modelValue: 'hi' })
    await w.setProps({ modelValue: '' })
    await vi.advanceTimersByTimeAsync(200)
    await press(w, 'record')
    expect(microphone.asked).not.toHaveBeenCalled()
    expect(looksReady(w, 'record')).toBe(false)
    await ready()
    await press(w, 'record')
    expect(microphone.asked).toHaveBeenCalledOnce()
  })

  it('made just when the clock ends the recording sends nothing', async () => {
    const w = mountComposer()
    await record(w, RECORDING_LIMIT_MS + 50)
    await settle()
    expect(has(w, 'preview')).toBe(true)
    await press(w, 'send')
    expect(upload).not.toHaveBeenCalled()
  })
})

describe('a calm person', () => {
  it('can press the microphone as soon as the page shows it', async () => {
    const w = mountComposer()
    // Vue takes no click in the very millisecond a button came.
    await vi.advanceTimersByTimeAsync(1)
    expect(looksReady(w, 'record')).toBe(true)
    await press(w, 'record')
    expect(has(w, 'recording')).toBe(true)
  })

  it('sees when a button is ready, and one press then works', async () => {
    const w = mountComposer()
    await record(w)
    await press(w, 'stop')
    expect(looksReady(w, 'send')).toBe(false)
    await vi.advanceTimersByTimeAsync(SWAP_MS)
    expect(looksReady(w, 'send')).toBe(true)
    await press(w, 'send')
    expect(upload).toHaveBeenCalledOnce()
  })

  it('and an impatient one too: more taps keep it waiting, and it looks so all the time', async () => {
    const w = mountComposer()
    await record(w)
    await press(w, 'stop')
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(300)
      expect(looksReady(w, 'send')).toBe(false)
      await press(w, 'send')
    }
    expect(upload).not.toHaveBeenCalled()
    await ready()
    expect(looksReady(w, 'send')).toBe(true)
    await press(w, 'send')
    expect(upload).toHaveBeenCalledOnce()
  })

  it('who writes a text sees no button wait', async () => {
    const w = mountComposer()
    await ready()
    await w.setProps({ modelValue: 'h' })
    expect(w.get('button.btn-primary').element.closest('[class*="[&_button]:opacity-50"]')).toBeNull()
    await w.get('button.btn-primary').trigger('click')
    expect(w.emitted('send')).toHaveLength(1)
  })

  it('can type while the buttons change', async () => {
    const w = await preview()
    await press(w, 'discard')
    const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    w.get('textarea').element.dispatchEvent(e)
    expect(w.emitted('send')).toHaveLength(1)
  })
})

describe('a key that is held down', () => {
  const held = (el: Element, key: string) => {
    const e = new KeyboardEvent('keydown', { key, repeat: true, bubbles: true, cancelable: true })
    el.dispatchEvent(e)
    return e.defaultPrevented
  }

  // The keyboard may wait longer than the buttons do before it repeats.
  it.each(['Enter', ' '])('presses none of the buttons that come next, however long it waits (%j)', async key => {
    const w = mountComposer()
    await ready()
    expect(held(button(w, 'record').element, key)).toBe(true)
    await record(w)
    expect(held(button(w, 'stop').element, key)).toBe(true)
    await stop(w)
    for (const part of ['listen', 'discard', 'send']) expect(held(button(w, part).element, key)).toBe(true)
  })

  it('a first press right after the change counts for nothing either; Tab does', async () => {
    const w = mountComposer()
    await record(w)
    await press(w, 'stop')
    const down = (key: string) => {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      button(w, 'listen').element.dispatchEvent(e)
      return e.defaultPrevented
    }
    expect(down('Enter')).toBe(true)
    expect(down(' ')).toBe(true)
    expect(down('Tab')).toBe(false)
  })
})

it('a hold still ends in the preview, whatever lies under the finger then', async () => {
  const w = mountComposer()
  await ready()
  await button(w, 'record').trigger('pointerdown', { button: 0, isPrimary: true })
  await vi.advanceTimersByTimeAsync(2000)
  window.dispatchEvent(new Event('pointerup'))
  await settle()
  await button(w, 'send').trigger('click')
  expect(FakeRecorder.made).toHaveLength(1)
  expect(recordings.size).toBe(1)
  expect(upload).not.toHaveBeenCalled()
})
