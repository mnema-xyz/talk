import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ReplyPreview from './ReplyPreview.vue'
import ForwardedQuote from './ForwardedQuote.vue'
import LaterList from './LaterList.vue'
import PinnedMessages from './PinnedMessages.vue'
import SearchResultItem from './SearchResultItem.vue'
import SavedEntry from './SavedEntry.vue'
import { useMessageActions } from '../composables/useMessageActions'
import { useMessageMenu } from '../composables/useMessageMenu'
import { closeForward, pendingForward } from '../lib/forwardDialog'
import { markPreviewEdited } from '../lib/replies'
import { dmPreview, lastMessageOf } from '../../dm/lib/dmList'
import { buildNotificationBody } from '../../stores/chat/notifications'
import { useChatStore } from '../../stores/chat'
import { useLaterStore } from '../../stores/later'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { voiceAttachment } from '../../shared/voiceMessage.fixture'
import { channelFixture, fixtureId, messageFixture, FIXTURE_TIMESTAMP } from '../../test-fixtures.fixture'
import { setLocale } from '../../i18n'

const apiMock = vi.fn<(path: string) => Promise<unknown>>()
vi.mock('../../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../shared/lib/api')>()),
  api: (path: string) => apiMock(path)
}))

enableAutoUnmount(afterEach)
const global = { directives: { tooltip: () => undefined, 'full-text': () => undefined } }
const spoken = messageFixture({ id: fixtureId(30), content: '', attachments: [voiceAttachment()] })

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  apiMock.mockReset()
  closeForward()
  useChatStore().activeChannel = channelFixture({ id: fixtureId(2) })
})

describe('a voice message has no words, and is called by its name', () => {
  it('in the reply above an answer, with a microphone', () => {
    const w = mount(ReplyPreview, { props: { reply: { id: fixtureId(30), deleted: false, user_id: fixtureId(5), username: 'alice', has_attachments: true, has_voice: true } }, global })
    expect(w.text()).toContain('Click to hear the voice message')
    expect(w.find('.lucide-mic').exists()).toBe(true)
  })

  it('in a reply that is patched when the original changes', () => {
    const reply = messageFixture({ reply_to_id: spoken.id, reply_to: { id: spoken.id, deleted: false } })
    markPreviewEdited([[reply]], { id: spoken.id, attachments: spoken.attachments })
    expect(reply.reply_to?.has_voice).toBe(true)
  })

  it('in a forwarded message', async () => {
    apiMock.mockResolvedValue({
      available: true, message_id: fixtureId(30), channel_id: fixtureId(2), content: '', has_voice: true, attachment_count: 1,
      author: { id: fixtureId(5), username: 'alice' }, created_at: FIXTURE_TIMESTAMP
    })
    const w = mount(ForwardedQuote, { props: { msg: messageFixture({ id: fixtureId(31), forward: { forwarded: true } }) }, global })
    await flushPromises()
    expect(w.text()).toContain('Voice message')
  })

  it('in the list of reminders', () => {
    useServerFeaturesStore().list = ['reminders']
    useLaterStore().reminders = [{
      id: fixtureId(40), available: true, remind_at: FIXTURE_TIMESTAMP, created_at: FIXTURE_TIMESTAMP, delivered_at: null,
      message: { id: spoken.id, channel_id: fixtureId(2), parent_id: null, channel_name: 'general', dm: false, author: 'Alice', snippet: '', has_voice: true }
    }]
    expect(mount(LaterList, { global }).text()).toContain('Voice message')
  })

  it('among the pins', async () => {
    apiMock.mockResolvedValue([{ ...spoken, is_pinned: true }])
    const w = mount(PinnedMessages, { global })
    await w.find('[data-testid="pinned-button"]').trigger('click')
    await flushPromises()
    expect(w.text()).toContain('Voice message')
    expect(w.text()).not.toContain('Attachment')
  })

  it('among the search results', () => {
    const w = mount(SearchResultItem, { props: { msg: spoken, index: 0, selected: false, voice: false, terms: [] }, global })
    expect(w.text()).toContain('Voice message')
    expect(w.text()).not.toContain('Attachment')
  })

  it('among the saved messages', () => {
    const w = mount(SavedEntry, { props: { entry: { message_id: spoken.id, saved_at: FIXTURE_TIMESTAMP, available: true, note: '', message: spoken } }, global })
    expect(w.text()).toContain('Voice message')
  })

  it('in the dialog that forwards it', () => {
    useServerFeaturesStore().loaded = true
    useServerFeaturesStore().list = ['forward']
    const actions = { ...useMessageActions(), pickerId: ref<string | null>(null) }
    const items = useMessageMenu({ actions, reply: vi.fn() }).itemsFor(spoken)
    const row = items.find(i => 'label' in i && i.label.startsWith('Forward'))
    if (row && 'action' in row) void row.action()
    expect(pendingForward.value?.excerpt).toBe('Voice message')
  })

  it('in the notification of the open page', () => {
    expect(buildNotificationBody(spoken)).toBe('Voice message')
  })

  it('in the list of conversations', () => {
    const last = lastMessageOf(spoken)
    expect(last.has_voice).toBe(true)
    expect(dmPreview({ group: false, members: [], last_message: last } as never, 'me').kind).toBe('voice')
  })
})
