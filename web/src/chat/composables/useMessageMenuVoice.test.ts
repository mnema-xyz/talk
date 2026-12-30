import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useMessageMenu } from './useMessageMenu'
import { useMessageActions } from './useMessageActions'
import ContextMenuRow from '../../shared/components/ContextMenuRow.vue'
import { useChatStore } from '../../stores/chat'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { voiceAttachment } from '../../shared/voiceMessage.fixture'
import { channelFixture, messageFixture } from '../../test-fixtures.fixture'
import { setLocale } from '../../i18n'
import type { Message } from '../../types/domain'

const SENTENCE = 'This community has no text for voice messages.'

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  useChatStore().activeChannel = channelFixture({ id: 'ch1' })
  useServerFeaturesStore().loaded = true
})

const items = (msg: Message) => {
  const actions = { ...useMessageActions(), pickerId: ref<string | null>(null) }
  return useMessageMenu({ actions, reply: vi.fn() }).itemsFor(msg)
}
const note = (msg: Message) => items(msg).find(i => i.label === SENTENCE)
const spoken = messageFixture({ attachments: [voiceAttachment()] })

describe('the menu of a voice message where there is no text', () => {
  it('says so', () => {
    expect(note(spoken)).toMatchObject({ disabled: true, note: true })
  })

  it('says nothing where there is text, for another message, a removed file, or before the features are known', () => {
    expect(note(messageFixture({}))).toBeUndefined()
    expect(note(messageFixture({ attachments: [voiceAttachment({ is_deleted: true })] }))).toBeUndefined()
    useServerFeaturesStore().loaded = false
    expect(note(spoken)).toBeUndefined()
    useServerFeaturesStore().loaded = true
    useServerFeaturesStore().list = ['messages.voice_text']
    expect(note(spoken)).toBeUndefined()
  })

  it('is a row a keyboard reaches, in full and not dimmed', () => {
    const row = mount(ContextMenuRow, { props: { item: note(spoken)! } }).get('button')
    expect(row.attributes('disabled')).toBeUndefined()
    expect(row.attributes('aria-disabled')).toBe('true')
    expect(row.classes()).not.toContain('opacity-40')
    expect(row.get('.flex-col > span').classes()).not.toContain('truncate')
  })
})
