// The guests' live socket (GET /api/guest/ws) as the page sees it. A chat and a
// post use the small adapter below, a Talk the one of the call (guest/call),
// tests a fixture that drives every event directly.
import type { GuestchatMessage, GuestchatReactions } from '../../types/rest'
import type { WireGuestState } from '../../types/eventShapes'
import { isRecord } from '../../types/validation'

export interface GuestVoiceParticipant {
  id: string
  displayName: string
  avatarUrl: string
  isGuest: boolean
  muted: boolean
  deafened: boolean
  speaking: boolean
  joinedAt: string
}

export type GuestLiveEvent =
  | { type: 'guest_state'; payload: WireGuestState }
  | { type: 'guest_message_create'; payload: GuestchatMessage }
  | { type: 'guest_message_update'; payload: GuestchatMessage }
  | { type: 'guest_message_delete'; payload: { id: string } }
  | { type: 'guest_message_reaction'; payload: GuestchatReactions }
  | { type: 'voice_snapshot'; payload: { participants: GuestVoiceParticipant[] } }
  | { type: 'voice_join'; payload: { participant: GuestVoiceParticipant; startedAt?: string } }
  | { type: 'voice_leave'; payload: { userId: string } }
  | { type: 'voice_speaking'; payload: { userId: string; active: boolean } }
  | { type: 'voice_mute_state'; payload: { userId: string; muted: boolean; deafened: boolean } }
  | { type: 'voice_rooms'; payload: { startedAt: string | null } }
  | { type: 'voice_kicked'; payload: { reason: string } }
  | { type: 'typing'; payload: { userId: string; displayName: string } }
  | { type: 'reconnected' }

export type GuestLiveStatus = 'connecting' | 'open' | 'reconnecting' | 'closed'

export interface GuestLiveClient {
  connect: () => void
  disconnect: () => void
  sendTyping: () => void
  onEvent: (fn: (ev: GuestLiveEvent) => void) => () => void
  onStatus: (fn: (status: GuestLiveStatus) => void) => () => void
}

/** The socket of a guest in a Talk. The call keeps the seat over a drop of the connection by itself. */
export interface GuestTalkLive extends GuestLiveClient {
  joinTalk: () => void
  leaveTalk: () => void
}

function asParticipant(raw: Record<string, unknown>): GuestVoiceParticipant | null {
  if (typeof raw['id'] !== 'string') return null
  // Never read raw['username'] — a guest's sign-in name (guest-1) must never be shown.
  const displayName = typeof raw['display_name'] === 'string' && raw['display_name'].trim() ? raw['display_name'] : '…'
  return {
    id: raw['id'],
    displayName,
    avatarUrl: typeof raw['avatar_url'] === 'string' ? raw['avatar_url'] : '',
    isGuest: raw['is_guest'] === true,
    muted: raw['muted'] === true,
    deafened: raw['deafened'] === true,
    speaking: false,
    joinedAt: typeof raw['joined_at'] === 'string' ? raw['joined_at'] : ''
  }
}

function parseVoiceSnapshot(channelId: string, payload: Record<string, unknown>): GuestLiveEvent {
  const room = payload[channelId]
  const participants: GuestVoiceParticipant[] = []
  if (isRecord(room)) {
    for (const entry of Object.values(room)) {
      const p = isRecord(entry) ? asParticipant(entry) : null
      if (p) participants.push(p)
    }
  }
  return { type: 'voice_snapshot', payload: { participants } }
}

function parseVoiceStateUpdate(payload: Record<string, unknown>): GuestLiveEvent | null {
  if (payload['action'] === 'leave') {
    return typeof payload['user_id'] === 'string'
      ? { type: 'voice_leave', payload: { userId: payload['user_id'] } }
      : null
  }
  if (payload['action'] === 'join' && isRecord(payload['user'])) {
    const participant = asParticipant(payload['user'])
    if (!participant) return null
    const startedAt = typeof payload['started_at'] === 'string' ? payload['started_at'] : undefined
    return { type: 'voice_join', payload: startedAt ? { participant, startedAt } : { participant } }
  }
  return null
}

type FrameParser = (p: Record<string, unknown>, channelId: string) => GuestLiveEvent | null

const FRAME_PARSERS: Readonly<Record<string, FrameParser>> = {
  guest_state: p => ({ type: 'guest_state', payload: p as WireGuestState }),
  guest_message_create: p => ({ type: 'guest_message_create', payload: p as GuestchatMessage }),
  guest_message_update: p => ({ type: 'guest_message_update', payload: p as GuestchatMessage }),
  guest_message_delete: p => (typeof p['id'] === 'string' ? { type: 'guest_message_delete', payload: { id: p['id'] } } : null),
  guest_message_reaction: p => ({ type: 'guest_message_reaction', payload: p as GuestchatReactions }),
  voice_snapshot: (p, ch) => parseVoiceSnapshot(ch, p),
  voice_state_update: p => parseVoiceStateUpdate(p),
  voice_speaking: p => (typeof p['user_id'] === 'string' ? { type: 'voice_speaking', payload: { userId: p['user_id'], active: p['active'] === true } } : null),
  voice_mute_state: p => (typeof p['user_id'] === 'string' ? { type: 'voice_mute_state', payload: { userId: p['user_id'], muted: p['muted'] === true, deafened: p['deafened'] === true } } : null),
  voice_rooms: (p, ch) => {
    if (!isRecord(p['started'])) return null
    const started = p['started'][ch]
    return { type: 'voice_rooms', payload: { startedAt: typeof started === 'string' ? started : null } }
  },
  voice_kicked: p => ({ type: 'voice_kicked', payload: { reason: typeof p['reason'] === 'string' ? p['reason'] : '' } }),
  typing: p => (typeof p['user_id'] === 'string'
    ? { type: 'typing', payload: { userId: p['user_id'], displayName: typeof p['display_name'] === 'string' ? p['display_name'] : '' } }
    : null)
}

/** Decodes one raw frame from GET /api/guest/ws into a typed GuestLiveEvent. */
export function parseGuestWsFrame(raw: string, channelId: string): GuestLiveEvent | null {
  let msg: unknown
  try { msg = JSON.parse(raw) } catch { return null }
  if (!isRecord(msg) || typeof msg['type'] !== 'string' || !isRecord(msg['payload'])) return null
  const parser = FRAME_PARSERS[msg['type']]
  return parser ? parser(msg['payload'], channelId) : null
}

const MAX_RECONNECT_DELAY_MS = 30_000

export interface GuestWsOptions {
  channelId: string
  scope: 'chat' | 'post'
  wsFactory?: (url: string) => WebSocket
  reconnectDelayMs?: number
}

export function guestWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${window.location.host}/api/guest/ws`
}

interface LiveSocketState {
  opts: GuestWsOptions
  makeWs: (url: string) => WebSocket
  delay: number
  failures: number
  listeners: Set<(ev: GuestLiveEvent) => void>
  statusListeners: Set<(s: GuestLiveStatus) => void>
  ws: WebSocket | null
  stopped: boolean
  hasConnectedOnce: boolean
  retryTimer: ReturnType<typeof setTimeout> | undefined
}

function sendSocketFrame(st: LiveSocketState, type: string, payload: Record<string, unknown>): void {
  if (st.ws?.readyState === 1) st.ws.send(JSON.stringify({ type, payload }))
}

function openGuestSocket(st: LiveSocketState): void {
  if (st.stopped) return
  const emit = (ev: GuestLiveEvent) => { for (const fn of [...st.listeners]) fn(ev) }
  const setStatus = (s: GuestLiveStatus) => { for (const fn of [...st.statusListeners]) fn(s) }
  setStatus(st.hasConnectedOnce ? 'reconnecting' : 'connecting')
  const sock = st.makeWs(guestWsUrl())
  st.ws = sock
  sock.addEventListener('open', () => {
    if (st.ws !== sock) return
    const reconnected = st.hasConnectedOnce
    st.hasConnectedOnce = true
    st.failures = 0
    setStatus('open')
    if (reconnected) emit({ type: 'reconnected' })
  })
  sock.addEventListener('message', event => {
    if (st.ws !== sock || typeof event.data !== 'string') return
    const parsed = parseGuestWsFrame(event.data, st.opts.channelId)
    if (!parsed) return
    if (parsed.type === 'guest_state' && parsed.payload.ended) st.stopped = true
    emit(parsed)
  })
  sock.addEventListener('close', () => {
    if (st.ws !== sock) return
    st.ws = null
    if (st.stopped) { setStatus('closed'); return }
    setStatus('reconnecting')
    const wait = Math.min(st.delay * 2 ** st.failures++, MAX_RECONNECT_DELAY_MS)
    st.retryTimer = setTimeout(() => openGuestSocket(st), wait)
  })
}

/** Real WebSocket adapter for GET /api/guest/ws with clean stop-on-ended handling. */
export function createGuestLiveSocket(opts: GuestWsOptions): GuestLiveClient {
  const st: LiveSocketState = {
    opts,
    makeWs: opts.wsFactory ?? ((url: string) => new WebSocket(url)),
    delay: opts.reconnectDelayMs ?? 1500,
    failures: 0,
    listeners: new Set(),
    statusListeners: new Set(),
    ws: null,
    stopped: false,
    hasConnectedOnce: false,
    retryTimer: undefined
  }
  const setStatus = (s: GuestLiveStatus) => { for (const fn of [...st.statusListeners]) fn(s) }

  return {
    connect: () => { st.stopped = false; openGuestSocket(st) },
    disconnect() {
      st.stopped = true
      clearTimeout(st.retryTimer)
      st.ws?.close()
      st.ws = null
      setStatus('closed')
    },
    sendTyping() {
      if (opts.scope !== 'post') sendSocketFrame(st, 'typing', { channel_id: opts.channelId })
    },
    onEvent: fn => { st.listeners.add(fn); return () => st.listeners.delete(fn) },
    onStatus: fn => { st.statusListeners.add(fn); return () => st.statusListeners.delete(fn) }
  }
}

function isTalkSeatEvent(ev: GuestLiveEvent): boolean {
  return ev.type === 'voice_snapshot' || ev.type === 'voice_rooms' || ev.type === 'voice_join'
    || ev.type === 'voice_leave' || ev.type === 'voice_speaking' || ev.type === 'voice_mute_state'
}

export interface FixtureGuestLive extends GuestTalkLive {
  push: (ev: GuestLiveEvent) => void
  setStatus: (s: GuestLiveStatus) => void
  readonly typingCount: number
  readonly joinTalkCount: number
  readonly leaveTalkCount: number
}

/** Deterministic in-memory fixture for tests and offline previews.
 * Matches the server's seat-first rule: voice_snapshot and voice_rooms arrive
 * only after joinTalk(), never on bare connect(). */
export function createFixtureGuestLive(initialEvents: readonly GuestLiveEvent[] = []): FixtureGuestLive {
  const listeners = new Set<(ev: GuestLiveEvent) => void>()
  const statusListeners = new Set<(s: GuestLiveStatus) => void>()
  let typingCount = 0
  let joinTalkCount = 0
  let leaveTalkCount = 0

  const push = (ev: GuestLiveEvent) => { for (const fn of [...listeners]) fn(ev) }
  const setStatus = (s: GuestLiveStatus) => { for (const fn of [...statusListeners]) fn(s) }

  return {
    connect() {
      setStatus('open')
      for (const ev of initialEvents) {
        if (!isTalkSeatEvent(ev)) push(ev)
      }
    },
    disconnect() { setStatus('closed') },
    joinTalk() {
      joinTalkCount++
      for (const ev of initialEvents) {
        if (isTalkSeatEvent(ev)) push(ev)
      }
    },
    leaveTalk() { leaveTalkCount++ },
    sendTyping() { typingCount++ },
    onEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    onStatus: fn => { statusListeners.add(fn); return () => statusListeners.delete(fn) },
    push,
    setStatus,
    get typingCount() { return typingCount },
    get joinTalkCount() { return joinTalkCount },
    get leaveTalkCount() { return leaveTalkCount }
  }
}
