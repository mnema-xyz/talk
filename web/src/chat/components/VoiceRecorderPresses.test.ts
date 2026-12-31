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
    expect(button(w, 'record').attributes('aria-disabled')).toBe('true')
    await ready()
    expect(button(w, 'record').attributes('aria-disabled')).toBeUndefined()
    await press(w, 'record')
    expect(microphone.asked).toHaveBeenCalledOnce()
  })

  describe('that is held down', () => {
    const down = (w: Shown, part: string) => button(w, part).trigger('pointerdown', { button: 0, isPrimary: true })
    /** Lets go: the click follows. */
    async function letGo(w: Shown, part: string, end = 'pointerup') {
      window.dispatchEvent(new Event(end))
      if (end === 'pointerup') await button(w, part).trigger('click', { detail: 1 })
      await settle()
    }

    async function pressedTooEarly(first: string, then: string, held: number) {
      clearRecordings()
      const w = mountComposer()
      await record(w)
      await press(w, first)
      await vi.advanceTimersByTimeAsync(150)
      microphone.asked.mockClear()
      await down(w, then)
      await vi.advanceTimersByTimeAsync(held)
      return w
    }

    // It counts by when it began.
    it.each([500, 700, 3000])('sends nothing and records nothing, however late it is let go (%i ms)', async held => {
      for (const [first, then] of [['stop', 'send'], ['discard', 'record']] as const) {
        const w = await pressedTooEarly(first, then, held)
        // It must not light up under a finger whose press will not count.
        expect(looksReady(w, then)).toBe(false)
        await letGo(w, then)
        await vi.advanceTimersByTimeAsync(100)
        expect(upload).not.toHaveBeenCalled()
        expect(microphone.asked).not.toHaveBeenCalled()
        await ready()
        expect(looksReady(w, then)).toBe(true)
        w.unmount()
      }
    })

    it('and began in time on "stop", when the clock ends the recording under the finger, sends nothing', async () => {
      const w = mountComposer()
      await record(w, RECORDING_LIMIT_MS - 200)
      await down(w, 'stop')
      await vi.advanceTimersByTimeAsync(1500)
      expect(has(w, 'preview')).toBe(true)
      expect(looksReady(w, 'send')).toBe(false)
      // A touch screen gives the click to what lies under the finger by then.
      await letGo(w, 'send')
      expect(upload).not.toHaveBeenCalled()
      await ready()
      await press(w, 'send')
      expect(upload).toHaveBeenCalledOnce()
    })

    it('counts, however slow it is, when the buttons did not change meanwhile', async () => {
      const w = await preview()
      await down(w, 'send')
      await vi.advanceTimersByTimeAsync(2000)
      expect(looksReady(w, 'send')).toBe(true)
      await letGo(w, 'send')
      expect(upload).toHaveBeenCalledOnce()
    })

    it.each(['pointerup', 'pointercancel', 'blur'])('is over with %s, and the next press works', async end => {
      const w = await pressedTooEarly('stop', 'send', 1000)
      await letGo(w, 'send', end)
      await ready()
      await press(w, 'send')
      expect(upload).toHaveBeenCalledOnce()
    })

    it('does not block for good when its end never comes: the next press or key ends it', async () => {
      for (const next of ['pointerdown', 'keydown']) {
        const w = await pressedTooEarly('stop', 'send', 5000)
        if (next === 'keydown') await button(w, 'listen').trigger('keydown', { key: 'Enter' })
        else await press(w, 'send')
        await ready()
        expect(looksReady(w, 'send')).toBe(true)
        w.unmount()
      }
    })

    it('is nothing to wait for with the right button, whose end the browser may keep', async () => {
      const w = mountComposer()
      await record(w)
      await press(w, 'stop')
      await button(w, 'send').trigger('pointerdown', { button: 2, isPrimary: true })
      await ready()
      expect(looksReady(w, 'send')).toBe(true)
    })

    it('stays too early when the buttons change once more under it', async () => {
      const w = await pressedTooEarly('stop', 'discard', 100)
      clearRecordings()
      await vi.advanceTimersByTimeAsync(SWAP_MS + 100)
      expect(looksReady(w, 'record')).toBe(false)
      await letGo(w, 'record')
      expect(microphone.asked).not.toHaveBeenCalled()
    })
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

describe('a page that hung', () => {
  /** A click that was made `after` the buttons changed and gets to the page only when the moment is long over. */
  async function late(after: number) {
    const w = mountComposer()
    await record(w)
    await press(w, 'stop')
    const changed = performance.now()
    await vi.advanceTimersByTimeAsync(SWAP_MS + 300)
    expect(looksReady(w, 'send')).toBe(true)
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    Object.defineProperty(click, 'timeStamp', { value: changed + after })
    button(w, 'send').element.dispatchEvent(click)
    await settle()
  }

  it.each([-200, 0, 350, SWAP_MS - 1])('takes no press that was made too early (%i ms after the change)', async after => {
    await late(after)
    expect(upload).not.toHaveBeenCalled()
  })

  it('takes one that was made after the moment', async () => {
    await late(SWAP_MS)
    expect(upload).toHaveBeenCalledOnce()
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

it('tells a screen reader which buttons do not count yet, and nothing more', async () => {
  const w = mountComposer()
  const waiting = (...parts: string[]) => parts.map(part => button(w, part).attributes('aria-disabled'))
  await record(w, 0)
  expect(waiting('stop', 'discard')).toEqual(['true', 'true'])
  await ready()
  expect(waiting('stop', 'discard')).toEqual([undefined, undefined])
  await press(w, 'stop')
  const said = button(w, 'status').text()
  expect(waiting('listen', 'discard', 'send')).toEqual(['true', 'true', 'true'])
  await ready()
  expect(waiting('listen', 'discard', 'send')).toEqual([undefined, undefined, undefined])
  expect(button(w, 'status').text()).toBe(said)
  await press(w, 'discard')
  expect(waiting('record')).toEqual(['true'])
  await ready()
  expect(waiting('record')).toEqual([undefined])
})
