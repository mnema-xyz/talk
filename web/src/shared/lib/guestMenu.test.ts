import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '../../stores/auth'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { useVoiceStore } from '../../stores/voice'
import { userFixture, voiceUserFixture } from '../../test-fixtures.fixture'
import type { GuestLink } from '../../types/rest'
import { useChatStore } from '../../stores/chat'
import { usePermissionsStore } from '../../stores/permissions'
import { useToastStore } from '../../stores/toast'
import { channelFixture } from '../../test-fixtures.fixture'
import { confirm } from './confirm'
import { guestMessageItems, guestPersonItems } from './guestMenu'
import { pendingModeration } from './moderation'

vi.mock('./confirm', () => ({ confirm: vi.fn(async () => false) }))

const link = {
  ask: false, channel_id: 'room', code: 'code', created_at: '2026-12-25T10:00:00Z', created_by: 'me',
  expires_at: '2026-12-25T14:00:00Z', guests: 0, hidden: false, id: 'link', max_guests: 4, scope: 'talk', works: true
} satisfies GuestLink

beforeEach(() => {
  setActivePinia(createPinia())
  const auth = useAuthStore()
  auth.user = userFixture({ id: 'me' })
  const voice = useVoiceStore()
  voice.channelUsers.room = { g: voiceUserFixture({ id: 'g', username: 'guest-1', display_name: 'Max', is_guest: true }) }
})

describe('a guest in the member menu', () => {
  const guest = { id: 'g', display_name: 'Max', username: 'guest-1', is_guest: true }

  it('offers nothing while the door is shut', () => {
    expect(guestPersonItems(guest)).toEqual([])
  })

  it('lets the maker remove the guest, and omits timeout and ban without those rights', () => {
    const door = useGuestDoorStore()
    door.released = true
    door.enabled = true
    door.links = [link]
    expect(guestPersonItems(guest).map(item => item.id)).toEqual(['guest-remove'])
  })
})

describe('what the guest entries do', () => {
  const guest = { id: 'g', display_name: 'Max', username: 'guest-1', is_guest: true }
  const message = { user_id: 'g', channel_id: 'room', display_name: 'Max', username: 'guest-1', id: 'm', is_guest: true }
  const open = () => {
    const door = useGuestDoorStore()
    door.released = true
    door.enabled = true
    door.links = [link]
    return door
  }
  const run = async (items: ReturnType<typeof guestPersonItems>, id: string) => {
    const item = items.find(entry => entry.id === id)
    if (item && 'action' in item) item.action?.()
    await flushPromises()
  }

  it('removes the guest only after a yes, and says when that failed', async () => {
    const door = open()
    const remove = vi.spyOn(door, 'removeGuest').mockResolvedValue(false)
    await run(guestPersonItems(guest), 'guest-remove')
    expect(remove).not.toHaveBeenCalled()
    vi.mocked(confirm).mockResolvedValueOnce(true)
    await run(guestPersonItems(guest), 'guest-remove')
    expect(remove).toHaveBeenCalledWith('g')
    expect(useToastStore().toasts.map(toast => toast.text)).toHaveLength(1)
  })

  it('opens the timeout and ban windows under the guest’s shown name', async () => {
    open()
    const perms = usePermissionsStore()
    vi.spyOn(perms, 'can').mockReturnValue(true)
    vi.spyOn(perms, 'outranksMember').mockReturnValue(true)
    await run(guestPersonItems(guest), 'guest-timeout')
    expect(pendingModeration.value).toMatchObject({ kind: 'timeout', target: { name: 'Max' } })
    await run(guestPersonItems(guest), 'guest-ban')
    expect(pendingModeration.value).toMatchObject({ kind: 'ban', target: { name: 'Max' } })
    pendingModeration.value = null
  })

  it('offers the same on a guest’s message, and nothing on a member’s', () => {
    expect(guestMessageItems(message, true)).toEqual([])
    open()
    expect(guestMessageItems(message, true).map(item => item.id)).toEqual(['guest-remove'])
    expect(guestMessageItems({ ...message, is_guest: false }, true)).toEqual([])
  })

  it('finds a guest who sits in no Talk through the open channel, and offers nothing without one', () => {
    open()
    useVoiceStore().channelUsers = {}
    expect(guestPersonItems(guest)).toEqual([])
    const chat = useChatStore()
    chat.activeChannel = channelFixture({ id: 'room', type: 'text' })
    expect(guestPersonItems(guest).map(item => item.id)).toEqual(['guest-remove'])
  })
})
