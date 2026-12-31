import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, type EffectScope } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '../../stores/auth'
import { useBlocksStore } from '../../stores/blocks'
import { useChatStore } from '../../stores/chat'
import { pendingConfirm } from '../../shared/lib/confirm'
import { setLocale } from '../../i18n'
import { useMessageActions } from '../composables/useMessageActions'
import { useMessageMenu } from '../composables/useMessageMenu'
import type { ChatRound } from '../../types/rest'
import type { Message } from '../../types/domain'
import { channelFixture, fixtureId, messageFixture, userFixture } from '../../test-fixtures.fixture'

const [ME, BEN, MAX, PIA, TOM, CH, MSG] = [1, 11, 12, 13, 14, 2, 3].map(fixtureId) as [string, string, string, string, string, string, string]
const NOW = '2026-10-22T16:00:00Z'
let scope: EffectScope
let actions: ReturnType<typeof useMessageActions>

const card = (state: Partial<ChatRound> = {}, message: Partial<Message> = {}) => messageFixture({
  id: MSG, channel_id: CH, user_id: ME, content: 'Among Us?', created_at: NOW,
  round: { start_time: '2026-10-22T19:00:00Z', closes_at: '2026-10-22T19:00:00Z', needed: 3, in: [BEN, MAX], state: 'open', ...state }, ...message
})
async function askToDelete(msg: Message) {
  const done = actions.deleteMessage(msg)
  await nextTick()
  return { done, asked: pendingConfirm.value! }
}

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(NOW))
  useAuthStore().user = userFixture({ id: ME })
  const chat = useChatStore()
  chat.activeChannel = channelFixture({ id: CH, type: 'text' })
  chat.members = [[BEN, 'Ben'], [MAX, 'Max'], [PIA, 'Pia'], [TOM, 'Tom']].map(([id, display_name]) => userFixture({ id: id!, display_name: display_name! })) as never
  vi.spyOn(chat, 'deleteMessage').mockResolvedValue(undefined)
  vi.spyOn(chat, 'callOffRound').mockResolvedValue(undefined)
  scope = effectScope()
  actions = scope.run(() => useMessageActions())!
})
afterEach(() => { scope.stop(); pendingConfirm.value = null; vi.useRealTimers(); vi.restoreAllMocks() })

describe('deleting the message of an open "Who\'s in?"', () => {
  it('says that this calls it off, who is told, and the other way', async () => {
    const { done, asked } = await askToDelete(card())
    expect(asked).toMatchObject({
      title: 'Delete message?', body: 'That calls it off. Ben and Max are in. People who are in are normally told.',
      note: 'If you only call it off, the message stays in the chat.', confirmLabel: 'Delete anyway', cancelLabel: 'Keep', alternative: { label: 'Call it off' }
    })
    asked.resolve(true)
    expect(await done).toBe(true)
    expect(useChatStore().deleteMessage).toHaveBeenCalledWith(CH, MSG)
    expect(useChatStore().callOffRound).not.toHaveBeenCalled()
  })

  it('calls it off instead and keeps the message', async () => {
    const { done, asked } = await askToDelete(card())
    asked.resolve(false)
    asked.alternative!.run()
    expect(await done).toBe(false)
    await flushPromises()
    expect(useChatStore().callOffRound).toHaveBeenCalledWith(CH, MSG)
    expect(useChatStore().deleteMessage).not.toHaveBeenCalled()
  })

  it.each([
    [[BEN], 'That calls it off. Ben is in. People who are in are normally told.'],
    [[], 'That calls it off. Nobody is in yet.'],
    [[BEN, MAX, PIA, TOM], 'That calls it off. Ben, Max, Pia, and 1 other are in. People who are in are normally told.']
  ])('names who said yes: %j', async (yes, body) => {
    expect((await askToDelete(card({ in: yes }))).asked.body).toBe(body)
  })

  it('promises no word after the start, when the server sends none', async () => {
    vi.setSystemTime(new Date('2026-10-22T19:30:00Z'))
    expect((await askToDelete(card({ closes_at: '2026-10-22T21:00:00Z' }))).asked.body).toBe('That calls it off.')
  })

  it('offers a moderator only to delete, and leaves themselves out of those who are told', async () => {
    useAuthStore().user = userFixture({ id: MAX })
    const { asked } = await askToDelete(card())
    expect(asked).toMatchObject({ body: 'That calls it off. Ben is in. People who are in are normally told.', confirmLabel: 'Delete' })
    expect(asked.alternative).toBeUndefined()
    expect(asked.note).toBeUndefined()
  })

  it('does not say that nobody is in when the one who is in is the reader, or an account that is gone', async () => {
    expect((await askToDelete(card({ in: [fixtureId(99)] }))).asked.body).toBe('That calls it off.')
    expect((await askToDelete(card({ in: [fixtureId(99), BEN] }))).asked.body).toBe('That calls it off. Ben is in. People who are in are normally told.')
    useAuthStore().user = userFixture({ id: MAX })
    expect((await askToDelete(card({ in: [MAX] }))).asked.body).toBe('That calls it off.')
  })

  it('leaves out whom who asked has blocked, and names whom only a moderator has', async () => {
    vi.spyOn(useBlocksStore(), 'isBlocked').mockImplementation(id => id === BEN)
    expect((await askToDelete(card())).asked.body).toBe('That calls it off. Max is in. People who are in are normally told.')
    expect((await askToDelete(card({ in: [BEN] }))).asked.body).toBe('That calls it off.')
    useAuthStore().user = userFixture({ id: PIA })
    expect((await askToDelete(card())).asked.body).toBe('That calls it off. Ben and Max are in. People who are in are normally told.')
  })

  it('asks as for any message once it is over', async () => {
    const { asked } = await askToDelete(card({ state: 'called_off' }))
    expect(asked.body).toBe('The message disappears for everyone. This can’t be undone.')
    expect(asked.alternative).toBeUndefined()
  })
})

it('offers no editing: the question stands once others answered it', () => {
  const menu = scope.run(() => useMessageMenu({ actions, reply: () => undefined }))!
  const labels = (msg: Message) => menu.itemsFor(msg).map(item => item.label)
  expect(labels(messageFixture({ id: MSG, channel_id: CH, user_id: ME }))).toContain('Edit message')
  expect(labels(card())).not.toContain('Edit message')
  actions.startEdit(card())
  expect(actions.editingId.value).toBeNull()
})
