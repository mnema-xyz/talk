import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useBlocksStore } from '../../stores/blocks'
import type { useChatStore } from '../../stores/chat'
import { COMMUNITY_WAIT_MS, loadCommunityData } from './communityLoad'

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

  it('goes on without an answer that does not come', async () => {
    vi.useFakeTimers()
    try {
      const answered = vi.fn(() => Promise.resolve())
      const chat = {
        fetchChannels: answered, fetchMembers: answered, fetchReadState: answered,
        fetchNotificationSettings: () => new Promise<void>(() => {})
      } as unknown as ReturnType<typeof useChatStore>
      useBlocksStore().load = answered as never
      const done = vi.fn()
      void loadCommunityData(chat).then(done)
      await vi.advanceTimersByTimeAsync(COMMUNITY_WAIT_MS - 1)
      expect(done).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(done).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})
