import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref, shallowRef, type EffectScope } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { rememberChoice } from '../lib/roundMemory'
import { ApiError } from '../../shared/lib/api'
import { t } from '../../i18n'
import type { Channel, Message } from '../../types/domain'
import { categoryFixture, channelFixture, fixtureId, messageFixture, userFixture } from '../../test-fixtures.fixture'
import { UNDO_MS, useRoundAsk, type RoundAsk } from './useRoundAsk'

const [ME, TEXT, TALK, FORUM] = [1, 21, 22, 23].map(fixtureId) as [string, string, string, string]
const text = channelFixture({ id: TEXT, type: 'text' })
const talk = channelFixture({ id: TALK, name: 'Lounge', type: 'voice' })
const canSend = ref(true)
const channel = shallowRef<Channel | null>(text)
const onAsked = vi.fn<() => void>()
let scope: EffectScope
let ask: RoundAsk

beforeEach(() => {
  setActivePinia(createPinia())
  vi.useFakeTimers()
  canSend.value = true
  channel.value = text
  onAsked.mockClear()
  useAuthStore().user = userFixture({ id: ME })
  useServerFeaturesStore().list = ['messages.rounds']
  useChatStore().categories = [categoryFixture({ id: 'c', channels: [text, talk] })]
  rememberChoice(ME, { text: 'Among Us?', when: 'now', needed: 3, talkId: TALK })
  scope = effectScope()
  ask = scope.run(() => useRoundAsk({ channel: () => channel.value, canSend: () => canSend.value, onAsked }))!
})
afterEach(() => { scope.stop(); vi.useRealTimers(); vi.restoreAllMocks() })

const posted = () => vi.spyOn(useChatStore(), 'askRound').mockResolvedValue(messageFixture())

describe('where it is offered', () => {
  it('needs a channel of the community and the right to write there', () => {
    expect(ask.offered.value).toBe(true)
    canSend.value = false
    expect(ask.offered.value).toBe(false)
    canSend.value = true
    for (const other of [null, channelFixture({ id: FORUM, type: 'forum' })]) {
      channel.value = other
      expect(ask.offered.value).toBe(false)
    }
  })

  it('leaves out a conversation the member may write in, and its call', () => {
    useChatStore().dms = [{ id: TEXT, call: { talk_id: TALK } }] as never
    expect(ask.offered.value).toBe(false)
    channel.value = talk
    expect(ask.offered.value).toBe(false)
  })

  it('takes back what is open or waiting when the right goes', async () => {
    const post = posted()
    ask.openForm()
    ask.askAgain()
    canSend.value = false
    await nextTick()
    expect(ask.formOpen.value).toBe(false)
    vi.advanceTimersByTime(UNDO_MS)
    expect(post).not.toHaveBeenCalled()
  })
})

it('names the Talk whose chat it is asked in, the first time', () => {
  localStorage.clear()
  scope.stop()
  scope = effectScope()
  channel.value = talk
  ask = scope.run(() => useRoundAsk({ channel: () => channel.value, canSend: () => true, onAsked }))!
  ask.openForm()
  expect(ask.draft).toEqual({ text: '', when: 'now', needed: 3, talkId: TALK, custom: null })
})

it('leaves out a Talk the member can no longer join', async () => {
  const post = posted()
  useChatStore().categories = [categoryFixture({ id: 'c', channels: [text] })]
  expect(ask.again.value?.talkId).toBeNull()
  ask.openForm()
  await ask.submit(new Date())
  expect(post.mock.calls[0]?.[1]).not.toHaveProperty('talk_id')
})

it('starts slow mode once the question is out', async () => {
  posted()
  ask.askAgain()
  expect(onAsked).not.toHaveBeenCalled()
  vi.advanceTimersByTime(UNDO_MS)
  await flushPromises()
  expect(onAsked).toHaveBeenCalledOnce()
})

it('asks for the nine o’clock that stood on the button, though its seconds to undo ran past it', async () => {
  const post = posted()
  vi.setSystemTime(new Date(2026, 9, 22, 20, 59, 57))
  rememberChoice(ME, { text: 'Among Us?', when: 'evening', needed: 3, talkId: TALK })
  scope.stop()
  scope = effectScope()
  ask = scope.run(() => useRoundAsk({ channel: () => channel.value, canSend: () => true, onAsked }))!
  ask.askAgain()
  await vi.advanceTimersByTimeAsync(UNDO_MS)
  expect(post.mock.calls[0]?.[1].start_time).toBe(new Date(2026, 9, 22, 21, 0).toISOString())
})

it('keeps the question somebody started elsewhere while the first went out', async () => {
  let finish: (message: Message) => void = () => undefined
  vi.spyOn(useChatStore(), 'askRound').mockImplementation(() => new Promise(resolve => { finish = resolve }))
  ask.openForm()
  const asking = ask.submit(new Date())
  channel.value = talk
  ask.openForm()
  ask.draft.text = 'Chess?'
  finish(messageFixture())
  await asking
  expect(ask.draft.text).toBe('Chess?')
  expect(ask.formOpen.value).toBe(true)
})

it.each([
  ['the server did not answer', new ApiError(0, 'NETWORK', 'offline'), () => t('round.unanswered')],
  ['another account signed in here, and nothing went out', new ApiError(0, 'ACCOUNT_CHANGED', 'refused here'), () => 'refused here']
])('says why a question was not posted: %s', async (_, error, words) => {
  vi.spyOn(useChatStore(), 'askRound').mockRejectedValue(error)
  ask.openForm()
  await ask.submit(new Date())
  await flushPromises()
  expect(ask.error.value).toBe(words())
})
