import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ref } from 'vue'
import { useGuestMessages } from './useGuestMessages'
import { GuestApiError, type GuestApi } from '../lib/guestApi'
import { createFixtureGuestLive } from '../lib/guestLive'
import { setGuestLocale } from '../lib/guestI18n'
import type { GuestMe, GuestchatMessage } from '../../types/rest'

const ME: GuestMe = {
  id: 'u-guest',
  name: 'Max',
  membership: 'none',
  place: { scope: 'chat', name: 'playtests' },
  channel_id: 'ch-1',
  can_write: true,
  can_react: true,
  can_speak: false,
  entered_at: '2026-12-25T10:00:00Z',
  ends_at: '2026-12-25T22:00:00Z'
}

function makeMsg(id: string, text: string, own = false): GuestchatMessage {
  return {
    id,
    author: { id: own ? ME.id : 'u-anna', name: own ? 'Max' : 'Anna', is_guest: own, is_bot: false },
    text,
    created_at: '2026-12-25T10:01:00Z',
    is_edited: false,
    files: [],
    reactions: [],
    for_you: false
  }
}

function makeApi(overrides: Partial<GuestApi> = {}): GuestApi {
  return {
    fetchHealth: vi.fn(),
    getMe: vi.fn(),
    createChallenge: vi.fn(),
    checkLink: vi.fn(),
    enter: vi.fn(),
    askAgain: vi.fn(),
    askMembership: vi.fn().mockResolvedValue(undefined),
    signUp: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    listMessages: vi.fn().mockResolvedValue([makeMsg('m1', 'Welcome')]),
    postMessage: vi.fn().mockResolvedValue(makeMsg('m2', 'Hi', true)),
    editMessage: vi.fn().mockResolvedValue({ ...makeMsg('m2', 'Hi edited', true), is_edited: true }),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    toggleReaction: vi.fn().mockResolvedValue({ message_id: 'm1', reactions: [{ emoji: '👍', count: 1, mine: true }] }),
    ...overrides
  }
}

beforeEach(() => { setGuestLocale('en') })

describe('useGuestMessages', () => {
  it('loads, paginates, sends with reply+nonce, edits, deletes and toggles reactions', async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => makeMsg(`m-${i}`, `msg ${i}`))
    const api = makeApi({
      listMessages: vi.fn()
        .mockResolvedValueOnce(fifty)
        .mockResolvedValueOnce([makeMsg('m-old', 'older')])
    })
    const live = createFixtureGuestLive()
    const state = useGuestMessages({ api, live, me: ref(ME) })

    await state.loadInitial()
    expect(state.messages.value).toHaveLength(50)
    expect(state.hasMore.value).toBe(true)

    await state.loadOlder()
    expect(state.messages.value[0]?.id).toBe('m-old')
    expect(state.hasMore.value).toBe(false)

    state.replyTo.value = fifty[0]!
    expect(await state.send('Hi')).toBe(true)
    expect(api.postMessage).toHaveBeenCalledWith('Hi', expect.objectContaining({ replyToId: 'm-0', nonce: expect.any(String) }))
    expect(state.replyTo.value).toBeNull()

    expect(await state.edit('m2', 'Hi edited')).toBe(true)
    expect(state.messages.value.find(m => m.id === 'm2')?.is_edited).toBe(true)

    await state.toggleReaction('m-0', '👍')
    expect(state.messages.value.find(m => m.id === 'm-0')?.reactions).toHaveLength(0)
    await state.toggleReaction('m1', '👍')

    expect(await state.remove('m2')).toBe(true)
    expect(state.messages.value.find(m => m.id === 'm2')).toBeUndefined()
    state.dispose()
  })

  it('reconciles live events, typing indicator, reconnect reload and locked post errors', async () => {
    vi.useFakeTimers()
    const api = makeApi({
      postMessage: vi.fn().mockRejectedValue(new GuestApiError(403, 'FORBIDDEN', 'this post is locked', 'This post is locked.'))
    })
    const live = createFixtureGuestLive()
    const state = useGuestMessages({
      api,
      live,
      me: ref(ME),
      resolveName: id => (id === 'u-theo' ? 'Theo' : '')
    })
    await state.loadInitial()

    live.push({ type: 'guest_message_create', payload: makeMsg('m9', 'Live hello') })
    expect(state.messages.value.some(m => m.id === 'm9')).toBe(true)

    live.push({ type: 'guest_message_update', payload: { ...makeMsg('m9', 'Live updated'), is_edited: true } })
    expect(state.messages.value.find(m => m.id === 'm9')?.text).toBe('Live updated')

    live.push({ type: 'guest_message_reaction', payload: { message_id: 'm9', reactions: [{ emoji: '🔥', count: 2, mine: false }] } })
    expect(state.messages.value.find(m => m.id === 'm9')?.reactions[0]?.count).toBe(2)

    state.replyTo.value = makeMsg('m9', 'Live updated')
    live.push({ type: 'guest_message_delete', payload: { id: 'm9' } })
    expect(state.messages.value.some(m => m.id === 'm9')).toBe(false)
    expect(state.replyTo.value).toBeNull()

    live.push({ type: 'typing', payload: { userId: 'u-theo', displayName: '' } })
    expect(state.typingList.value).toEqual(['Theo'])
    vi.advanceTimersByTime(4500)
    expect(state.typingList.value).toEqual([])

    state.notifyTyping()
    expect(live.typingCount).toBe(1)

    live.push({ type: 'reconnected' })
    expect(api.listMessages).toHaveBeenCalledTimes(2)

    state.clear()
    expect(state.messages.value).toEqual([])

    expect(await state.send('Blocked')).toBe(false)
    expect(state.locked.value).toBe(true)
    expect(state.canWrite.value).toBe(false)

    state.dispose()
    vi.useRealTimers()
  })

  it('records fallback error messages when load, edit, delete or reaction fail', async () => {
    const boom = new Error('offline')
    const api = makeApi({
      listMessages: vi.fn().mockRejectedValue(boom),
      editMessage: vi.fn().mockRejectedValue(boom),
      deleteMessage: vi.fn().mockRejectedValue(boom),
      toggleReaction: vi.fn().mockRejectedValue(boom)
    })
    const live = createFixtureGuestLive()
    const state = useGuestMessages({ api, live, me: ref(ME) })

    await state.loadInitial()
    expect(state.error.value).toContain('load')
    expect(await state.edit('m1', 'x')).toBe(false)
    expect(state.error.value).toContain('save')
    expect(await state.remove('m1')).toBe(false)
    expect(state.error.value).toContain('delete')
    await state.toggleReaction('m1', '👍')
    expect(state.error.value).toContain('reaction')
    state.dispose()
  })

  it('does not auto-reload Talk messages on reconnect and ignores own or unknown typers', async () => {
    const api = makeApi()
    const live = createFixtureGuestLive()
    const talkMe: GuestMe = { ...ME, place: { scope: 'talk', name: 'Game night' }, can_speak: true }
    const state = useGuestMessages({ api, live, me: ref(talkMe) })
    await state.loadInitial()
    expect(api.listMessages).toHaveBeenCalledTimes(1)

    // Talk reconnects wait for voice_snapshot (seat) before loading messages.
    live.push({ type: 'reconnected' })
    expect(api.listMessages).toHaveBeenCalledTimes(1)

    // Typing resolves from loaded message authors, ignores own ID and unknown IDs.
    live.push({ type: 'typing', payload: { userId: ME.id, displayName: 'Max' } })
    live.push({ type: 'typing', payload: { userId: 'u-unknown', displayName: '' } })
    expect(state.typingList.value).toEqual([])
    live.push({ type: 'typing', payload: { userId: 'u-anna', displayName: '' } })
    expect(state.typingList.value).toEqual(['Anna'])
    state.clear()
    expect(state.typingList.value).toEqual([])
    state.dispose()
  })
})
