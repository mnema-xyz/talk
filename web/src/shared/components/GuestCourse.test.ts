import { beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { i18nPlugin } from '../../i18n'
import { useChatStore } from '../../stores/chat'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { channelFixture, messageFixture } from '../../test-fixtures.fixture'
import GuestCourse from './GuestCourse.vue'

const visit = (name: string, at: string) => ({ id: name, name, channel_id: 'room', link_id: 'l', link_owner_id: 'a', link_owner_name: 'Anna', at, present: true })
const names = (props: Record<string, unknown>) => mount(GuestCourse, { props, global: { plugins: [i18nPlugin] } })
  .findAll('[data-testid=guest-arrival]').map(row => row.text().split(' ')[0])

beforeEach(() => {
  setActivePinia(createPinia())
  const chat = useChatStore()
  chat.activeChannel = channelFixture({ id: 'room', type: 'text' })
  chat.messages = [messageFixture({ created_at: '2026-12-25T10:00:00Z' }), messageFixture({ created_at: '2026-12-25T12:00:00Z' })]
  const door = useGuestDoorStore()
  door.released = true
  door.enabled = true
  door.visits = [visit('Early', '2026-12-25T09:00:00Z'), visit('Between', '2026-12-25T11:00:00Z'), visit('Late', '2026-12-25T13:00:00Z')]
})

describe('arrival lines in the course of the messages', () => {
  it('stand before the first message after the arrival, and after the last one', () => {
    expect(names({ index: 0, at: '2026-12-25T10:00:00Z' })).toEqual(['Early'])
    expect(names({ index: 1, at: '2026-12-25T12:00:00Z' })).toEqual(['Between', 'Late'])
  })

  it('all show where there is no message yet, and never in a side panel', () => {
    expect(names({ empty: true })).toEqual(['Early', 'Between', 'Late'])
    expect(names({ empty: true, panel: true })).toEqual([])
    expect(names({})).toEqual([])
  })

  it('follow the thread’s own channel and replies in a forum post', () => {
    const chat = useChatStore()
    chat.threadReplies = [messageFixture({ created_at: '2026-12-25T12:00:00Z' })]
    expect(names({ list: 'thread', index: 0, at: '2026-12-25T12:00:00Z' })).toEqual(['Early', 'Between', 'Late'])
  })
})
