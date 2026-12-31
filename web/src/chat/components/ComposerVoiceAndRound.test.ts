import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { setLocale } from '../../i18n'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useCompactLayout } from '../../shared/composables/useCompactLayout'
import { fixtureId, messageFixture, userFixture } from '../../test-fixtures.fixture'
import { clearRecordings } from '../composables/voiceCapture'
import { recordings } from '../composables/voiceRecordings'
import { UNDO_MS } from '../composables/useRoundAsk'
import { lastChoice, rememberChoice } from '../lib/roundMemory'
import { installMicrophone, microphone, mountComposer, openChannel, record, removeMicrophone, settle, stop } from '../voiceRecorder.fixture'

// The recorder and "Who's in?" share the composer: neither takes anything from the other.
enableAutoUnmount(afterEach)

const ME = fixtureId(1)
const compact = useCompactLayout().isCompact
const el = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)
const undo = () => el('[data-testid="round-undo"]')
let ask: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  clearRecordings()
  installMicrophone()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(null, { status: 204 })))
  useServerFeaturesStore().list = ['messages.voice', 'messages.rounds']
  useAuthStore().user = userFixture({ id: ME })
  rememberChoice(ME, { text: 'Among Us?', when: 'now', needed: 3, talkId: null })
  ask = vi.spyOn(useChatStore(), 'askRound').mockResolvedValue(messageFixture())
  compact.value = true
  openChannel()
})
afterEach(() => { clearRecordings(); compact.value = false; removeMicrophone(); vi.restoreAllMocks() })

async function askAgain() {
  // Vue takes no click in the very millisecond a button came.
  await vi.advanceTimersByTimeAsync(1)
  el('[data-testid="composer-plus"]')!.click()
  await settle()
  el('[data-testid="round-ask-again"]')!.click()
  await settle()
}

describe('a composer with both', () => {
  it('has the microphone and the round button side by side, and the form does not hide the microphone', async () => {
    compact.value = false
    const w = mountComposer()
    expect(el('[data-voice-record]')).not.toBeNull()
    await w.get('[data-round-button]').trigger('click')
    await settle()
    expect(el('[data-testid="round-form"]')).not.toBeNull()
    expect(el('[data-voice-record]')).not.toBeNull()
  })

  it('keeps the microphone while a question waits for undo, and the bar off the reply it is not part of', async () => {
    const w = mountComposer({ replyingTo: { id: fixtureId(9), username: 'anna' } })
    await askAgain()
    expect(el('[data-voice-record]')).not.toBeNull()
    const reply = w.get('.rounded-t-lg').element
    expect(undo()!.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect((reply.nextElementSibling as HTMLElement).getAttribute('data-testid')).not.toBe('round-waiting')
  })

  it('records while a question waits, and both go their way', async () => {
    const w = mountComposer()
    await askAgain()
    await record(w, 2000)
    expect(undo()).not.toBeNull()
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    expect(ask).toHaveBeenCalledOnce()
    expect(el('[data-voice-recording]')).not.toBeNull()
    await stop(w)
    expect(recordings.size).toBe(1)
  })

  it('gives the focus to the recording when undo goes while it runs', async () => {
    const w = mountComposer()
    await askAgain()
    await record(w, 1000)
    undo()!.focus()
    undo()!.click()
    await settle()
    expect(document.activeElement).toBe(el('[data-voice-stop]'))
    expect(ask).not.toHaveBeenCalled()
  })

  it('leaves the channel without a question sent and with the recording kept there', async () => {
    const w = mountComposer()
    await askAgain()
    await record(w, 1000)
    openChannel(fixtureId(6), 'other')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    expect(ask).not.toHaveBeenCalled()
    expect(microphone.open()).toBe(0)
    expect([...recordings.keys()]).toEqual([fixtureId(5)])
  })
})

it('forgets the last question and the recording at sign-out', async () => {
  const w = mountComposer()
  await record(w)
  await stop(w)
  expect(recordings.size).toBe(1)
  await useAuthStore().logout()
  await settle()
  useChatStore().resetCommunityState()
  expect(recordings.size).toBe(0)
  expect(lastChoice(ME)).toBeNull()
})
