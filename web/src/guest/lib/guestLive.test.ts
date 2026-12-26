import { describe, it, expect, vi } from 'vitest'
import {
  createFixtureGuestLive,
  createGuestLiveSocket,
  parseGuestWsFrame,
  type GuestLiveEvent,
  type GuestLiveStatus
} from './guestLive'

class FakeWebSocket extends EventTarget {
  readyState = 0
  sent: string[] = []
  closed = false
  send(data: string) { this.sent.push(data) }
  close() { this.closed = true; this.readyState = 3; this.dispatchEvent(new Event('close')) }
  emitOpen() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
  emitMessage(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })) }
  emitDrop() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
}

describe('guestLive seam', () => {
  it('parses all guest socket event types, never leaks username, and ignores malformed frames', () => {
    const ch = 'ch-1'
    expect(parseGuestWsFrame('not-json', ch)).toBeNull()
    expect(parseGuestWsFrame(JSON.stringify({ type: 'unknown' }), ch)).toBeNull()
    expect(parseGuestWsFrame(JSON.stringify({ type: 'webrtc_kept', payload: { channel_id: ch } }), ch)).toBeNull()
    expect(parseGuestWsFrame(JSON.stringify({ type: 'guest_state', payload: { can_write: true, can_react: true, can_speak: false } }), ch)?.type).toBe('guest_state')
    expect(parseGuestWsFrame(JSON.stringify({ type: 'guest_message_delete', payload: { id: 'm1' } }), ch)).toEqual({ type: 'guest_message_delete', payload: { id: 'm1' } })

    const snap = parseGuestWsFrame(JSON.stringify({
      type: 'voice_snapshot',
      payload: { [ch]: { u1: { id: 'u1', username: 'guest-1', display_name: '', is_guest: true, muted: false, deafened: false, joined_at: '2026-12-25T10:00:00Z' } } }
    }), ch)
    expect(snap).toMatchObject({ type: 'voice_snapshot', payload: { participants: [{ id: 'u1', displayName: '…' }] } })
    expect(JSON.stringify(snap)).not.toContain('guest-1')

    expect(parseGuestWsFrame(JSON.stringify({
      type: 'voice_state_update',
      payload: { action: 'join', channel_id: ch, started_at: '2026-12-25T10:00:00Z', user: { id: 'u2', username: 'guest-2', display_name: 'Max', is_guest: true } }
    }), ch)).toMatchObject({ type: 'voice_join', payload: { participant: { id: 'u2', displayName: 'Max' }, startedAt: '2026-12-25T10:00:00Z' } })
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_state_update', payload: { action: 'leave', channel_id: ch, user_id: 'u2' } }), ch)).toEqual({ type: 'voice_leave', payload: { userId: 'u2' } })
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_speaking', payload: { user_id: 'u1', active: true } }), ch)).toEqual({ type: 'voice_speaking', payload: { userId: 'u1', active: true } })
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_mute_state', payload: { user_id: 'u1', muted: true, deafened: false } }), ch)).toEqual({ type: 'voice_mute_state', payload: { userId: 'u1', muted: true, deafened: false } })
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_rooms', payload: { started: { [ch]: '2026-12-25T09:50:00Z' } } }), ch)).toEqual({ type: 'voice_rooms', payload: { startedAt: '2026-12-25T09:50:00Z' } })
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_kicked', payload: { reason: 'voice_busy' } }), ch)).toEqual({ type: 'voice_kicked', payload: { reason: 'voice_busy' } })
    expect(parseGuestWsFrame(JSON.stringify({ type: 'typing', payload: { user_id: 'u1', display_name: 'Anna' } }), ch)).toEqual({ type: 'typing', payload: { userId: 'u1', displayName: 'Anna' } })
    expect(parseGuestWsFrame(JSON.stringify({ type: 'guest_message_create', payload: { id: 'm1' } }), ch)?.type).toBe('guest_message_create')
    expect(parseGuestWsFrame(JSON.stringify({ type: 'guest_message_update', payload: { id: 'm1' } }), ch)?.type).toBe('guest_message_update')
    expect(parseGuestWsFrame(JSON.stringify({ type: 'guest_message_reaction', payload: { message_id: 'm1', reactions: [] } }), ch)?.type).toBe('guest_message_reaction')

    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_state_update', payload: { action: 'join', user: { id: 1 } } }), ch)).toBeNull()
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_state_update', payload: { action: 'leave' } }), ch)).toBeNull()
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_state_update', payload: { action: 'other' } }), ch)).toBeNull()
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_speaking', payload: {} }), ch)).toBeNull()
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_mute_state', payload: {} }), ch)).toBeNull()
    expect(parseGuestWsFrame(JSON.stringify({ type: 'guest_message_delete', payload: {} }), ch)).toBeNull()
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_snapshot', payload: { [ch]: { bad: 'x' } } }), ch)).toEqual({ type: 'voice_snapshot', payload: { participants: [] } })
    expect(parseGuestWsFrame(JSON.stringify({ type: 'voice_rooms', payload: {} }), ch)).toBeNull()
    expect(parseGuestWsFrame(JSON.stringify({ type: 'typing', payload: {} }), ch)).toBeNull()
  })

  it('sends typing while open, reconnects on drop, and stops after guest_state.ended', () => {
    vi.useFakeTimers()
    const sockets: FakeWebSocket[] = []
    const events: GuestLiveEvent[] = []
    const statuses: GuestLiveStatus[] = []
    const live = createGuestLiveSocket({
      channelId: 'ch-1',
      scope: 'chat',
      reconnectDelayMs: 100,
      wsFactory: () => { const s = new FakeWebSocket(); sockets.push(s); return s as unknown as WebSocket }
    })
    live.onEvent(e => events.push(e))
    live.onStatus(s => statuses.push(s))

    live.connect()
    live.sendTyping()
    expect(sockets[0]!.sent).toHaveLength(0)
    sockets[0]!.emitOpen()
    live.sendTyping()
    expect(JSON.parse(sockets[0]!.sent[0]!)).toEqual({ type: 'typing', payload: { channel_id: 'ch-1' } })

    sockets[0]!.emitDrop()
    expect(statuses.at(-1)).toBe('reconnecting')
    vi.advanceTimersByTime(100)
    expect(sockets).toHaveLength(2)
    sockets[1]!.emitOpen()
    expect(events.some(e => e.type === 'reconnected')).toBe(true)

    sockets[1]!.emitMessage({ type: 'guest_state', payload: { can_write: true, can_react: false, can_speak: true } })
    sockets[1]!.emitMessage({ type: 'unknown', payload: {} })
    sockets[1]!.emitMessage({ type: 'guest_state', payload: { can_write: false, can_react: false, can_speak: false, ended: 'removed' } })
    sockets[1]!.emitDrop()
    vi.advanceTimersByTime(500)
    expect(sockets).toHaveLength(2)
    expect(statuses.at(-1)).toBe('closed')
    vi.useRealTimers()
  })

  it('waits longer after each refused connection, up to half a minute, and starts over once one opens', () => {
    vi.useFakeTimers()
    const sockets: FakeWebSocket[] = []
    const live = createGuestLiveSocket({
      channelId: 'ch-1',
      scope: 'chat',
      reconnectDelayMs: 10_000,
      wsFactory: () => { const s = new FakeWebSocket(); sockets.push(s); return s as unknown as WebSocket }
    })
    live.connect()
    for (const wait of [10_000, 20_000, 30_000, 30_000]) {
      const before = sockets.length
      sockets.at(-1)!.emitDrop()
      vi.advanceTimersByTime(wait - 1)
      expect(sockets).toHaveLength(before)
      vi.advanceTimersByTime(1)
      expect(sockets).toHaveLength(before + 1)
    }
    sockets.at(-1)!.emitOpen()
    sockets.at(-1)!.emitDrop()
    vi.advanceTimersByTime(10_000)
    expect(sockets).toHaveLength(6)
    live.disconnect()
    vi.useRealTimers()
  })

  it('sends no typing in a forum post, and holds fixture voice events until joinTalk', () => {
    const sockets: FakeWebSocket[] = []
    const postLive = createGuestLiveSocket({
      channelId: 'ch-1',
      scope: 'post',
      wsFactory: () => { const s = new FakeWebSocket(); sockets.push(s); return s as unknown as WebSocket }
    })
    postLive.connect()
    sockets[0]!.emitOpen()
    postLive.sendTyping()
    expect(sockets[0]!.sent).toHaveLength(0)
    postLive.disconnect()

    const fx = createFixtureGuestLive([
      { type: 'guest_state', payload: { can_write: true, can_react: true, can_speak: true } },
      { type: 'voice_rooms', payload: { startedAt: '2026-12-25T10:00:00Z' } }
    ])
    const seen: GuestLiveEvent[] = []
    fx.onEvent(e => seen.push(e))
    fx.connect()
    expect(seen.map(e => e.type)).toEqual(['guest_state'])
    fx.joinTalk()
    expect(seen.map(e => e.type)).toEqual(['guest_state', 'voice_rooms'])
    fx.sendTyping()
    fx.leaveTalk()
    expect(fx.typingCount).toBe(1)
    expect(fx.joinTalkCount).toBe(1)
    expect(fx.leaveTalkCount).toBe(1)
    fx.disconnect()
  })
})
