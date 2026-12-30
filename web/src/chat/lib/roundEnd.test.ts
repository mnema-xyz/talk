import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, type EffectScope } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { pendingConfirm } from '../../shared/lib/confirm'
import { setLocale } from '../../i18n'
import { useMessageActions } from '../composables/useMessageActions'
import { useMessageMenu } from '../composables/useMessageMenu'
import type { ChatRound } from './roundTypes'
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
  setLocale('de')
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
      title: 'Nachricht löschen?', body: 'Damit ist die Runde abgesagt. Ben und Max haben zugesagt und bekommen Bescheid.',
      note: 'Sagst du sie nur ab, bleibt die Nachricht im Chat stehen.', confirmLabel: 'Trotzdem löschen', cancelLabel: 'Behalten', alternative: { label: 'Runde absagen' }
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
    [[BEN], 'Damit ist die Runde abgesagt. Ben hat zugesagt und bekommt Bescheid.'],
    [[], 'Damit ist die Runde abgesagt. Bisher hat niemand zugesagt.'],
    [[BEN, MAX, PIA, TOM], 'Damit ist die Runde abgesagt. Ben, Max, Pia und 1 weitere Person haben zugesagt und bekommen Bescheid.']
  ])('names who said yes: %j', async (yes, body) => {
    expect((await askToDelete(card({ in: yes }))).asked.body).toBe(body)
  })

  it('promises no word after the start, when the server sends none', async () => {
    vi.setSystemTime(new Date('2026-10-22T19:30:00Z'))
    expect((await askToDelete(card({ closes_at: '2026-10-22T21:00:00Z' }))).asked.body).toBe('Damit ist die Runde abgesagt.')
  })

  it('offers a moderator only to delete, and leaves themselves out of those who are told', async () => {
    useAuthStore().user = userFixture({ id: MAX })
    const { asked } = await askToDelete(card())
    expect(asked).toMatchObject({ body: 'Damit ist die Runde abgesagt. Ben hat zugesagt und bekommt Bescheid.', confirmLabel: 'Löschen' })
    expect(asked.alternative).toBeUndefined()
    expect(asked.note).toBeUndefined()
  })

  it('asks as for any message once it is over', async () => {
    const { asked } = await askToDelete(card({ state: 'called_off' }))
    expect(asked.body).toBe('Die Nachricht verschwindet für alle. Das lässt sich nicht rückgängig machen.')
    expect(asked.alternative).toBeUndefined()
  })
})

it('offers no editing: the question stands once others answered it', () => {
  const menu = scope.run(() => useMessageMenu({ actions, reply: () => undefined }))!
  const labels = (msg: Message) => menu.itemsFor(msg).map(item => item.label)
  expect(labels(messageFixture({ id: MSG, channel_id: CH, user_id: ME }))).toContain('Nachricht bearbeiten')
  expect(labels(card())).not.toContain('Nachricht bearbeiten')
  actions.startEdit(card())
  expect(actions.editingId.value).toBeNull()
})
