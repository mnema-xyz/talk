import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useChatStore } from './chat'
import { useAuthStore } from './auth'
import { useServerFeaturesStore } from './serverFeatures'
import type { Member, User } from '../types/domain'
import { fixtureId, messageFixture, userFixture } from '../test-fixtures.fixture'

const http = vi.hoisted(() => ({ handle: (_url: string): unknown => [] }))
vi.mock('../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../shared/lib/api')>()),
  api: vi.fn((url: string) => Promise.resolve().then(() => http.handle(url)))
}))

const ann: Member = userFixture({ id: fixtureId(2), username: 'ann', display_name: 'Ann' })
const shown = { voice_seconds: 60, message_count: 5 }

function setup(member: Member, features = ['profile.activity_privacy']) {
  useAuthStore().user = userFixture({ id: fixtureId(1) })
  const server = useServerFeaturesStore()
  server.list = features
  server.loaded = true
  const chat = useChatStore()
  chat.members = [{ ...member }] // the store counts in place
  return chat
}
const totals = (user: Partial<User> | null | undefined) => [user?.voice_seconds, user?.message_count]

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  http.handle = () => []
})
afterEach(() => { vi.useRealTimers() })

describe('activity totals that are missing', () => {
  const live = (chat: ReturnType<typeof useChatStore>) => {
    chat.handleWSEvent({ type: 'message_create', payload: messageFixture({ user_id: ann.id, channel_id: fixtureId(9) }) })
    chat.handleWSEvent({ type: 'user_stats', payload: { user_id: ann.id, voice_seconds: 90 } })
    return totals(chat.members[0])
  }

  it('stay out when the member writes or leaves a Talk: counting on from nothing would show a wrong total', () => {
    expect(live(setup(ann))).toEqual([undefined, undefined])
  })

  it('are asked for once after the member was active: only the server knows whether these are the first', async () => {
    const chat = setup(ann)
    let reads = 0
    http.handle = url => { if (url === '/api/members') reads++; return [{ ...ann, message_count: 1 }] }
    live(chat)
    await vi.advanceTimersByTimeAsync(3000)
    expect(totals(chat.members[0])).toEqual([undefined, 1])
    // A member who hides them stays without: the list is not read again for each of their messages.
    chat.members = [{ ...ann }]
    live(chat)
    live(chat)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reads).toBe(1)
  })

  it('count from none for the member themselves', () => {
    const chat = setup(userFixture({ id: fixtureId(1) }))
    chat.handleWSEvent({ type: 'message_create', payload: messageFixture({ user_id: fixtureId(1), channel_id: fixtureId(9) }) })
    expect(chat.members[0]?.message_count).toBe(1)
  })

  it('follow live while they are shown, and count from none on an older server', () => {
    expect(live(setup({ ...ann, ...shown }))).toEqual([90, 6])
    setActivePinia(createPinia())
    expect(live(setup(ann, []))).toEqual([90, 1])
  })
})

describe('a switch that moved', () => {
  it('takes the totals out of an open profile and the list without a reload', async () => {
    const chat = setup({ ...ann, ...shown })
    http.handle = url => url.startsWith('/api/users/') ? { ...ann, ...shown } : [{ ...ann, ...shown }]
    await chat.openUserProfile(ann)
    expect(totals(chat.selectedUserProfile)).toEqual([60, 5])
    http.handle = url => url.startsWith('/api/users/') ? ann : [ann]
    chat.handleWSEvent({ type: 'member_stats_changed', payload: null })
    await vi.advanceTimersByTimeAsync(0)
    expect(totals(chat.selectedUserProfile)).toEqual([undefined, undefined])
    await vi.advanceTimersByTimeAsync(3000)
    expect(totals(chat.members[0])).toEqual([undefined, undefined])
  })

  it('is not undone by an answer to an earlier read that arrives late', async () => {
    const chat = setup({ ...ann, ...shown })
    let late = (_value: unknown) => {}
    http.handle = url => url.startsWith('/api/users/') ? new Promise(resolve => { late = resolve }) : []
    void chat.openUserProfile(ann)
    await vi.advanceTimersByTimeAsync(0)
    http.handle = url => url.startsWith('/api/users/') ? ann : [ann]
    chat.handleWSEvent({ type: 'member_stats_changed', payload: null })
    await vi.advanceTimersByTimeAsync(0)
    late({ ...ann, ...shown })
    await flushPromises()
    expect(totals(chat.selectedUserProfile)).toEqual([undefined, undefined])
  })

  it('opens a profile with the totals of the list, so a member who shows them never flashes as one who does not', () => {
    const chat = setup({ ...ann, ...shown })
    http.handle = () => new Promise(() => {})
    void chat.openUserProfile(ann)
    expect(totals(chat.selectedUserProfile)).toEqual([60, 5])
  })
})
