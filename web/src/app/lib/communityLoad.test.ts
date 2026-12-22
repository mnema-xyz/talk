import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useBlocksStore } from '../../stores/blocks'
import type { useChatStore } from '../../stores/chat'
import { loadCommunityData } from './communityLoad'

describe('loading the community after sign-in', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('reads channels, members, read state, notification settings and blocks together', async () => {
    const calls: string[] = []
    const reader = (name: string) => vi.fn(() => { calls.push(name); return Promise.resolve() })
    const chat = {
      fetchChannels: reader('channels'), fetchMembers: reader('members'),
      fetchReadState: reader('readState'), fetchNotificationSettings: reader('notifications')
    } as unknown as ReturnType<typeof useChatStore>
    const blocks = useBlocksStore()
    blocks.load = vi.fn(() => { calls.push('blocks'); return Promise.resolve() }) as never
    await loadCommunityData(chat)
    expect(calls.sort()).toEqual(['blocks', 'channels', 'members', 'notifications', 'readState'])
  })
})
