// The guest's socket while they are in a Talk: the members' transport (stores/socket.ts), because a call needs its pings.
// How long ago the server gave its last sign decides whether this page goes on sending.
import type { GuestMe } from '../../types/rest'
import { closeSocket, createSocketState, installSocketRetry, openSocket, type SocketState } from '../../stores/socket'
import { guestWsUrl, type GuestLiveEvent, type GuestLiveStatus } from '../lib/guestLive'

export interface GuestSocketHooks {
  /** Whether the visit still stands; null when the server cannot be reached. */
  checkVisit(): Promise<boolean | null>
  message(data: string): void
  dropped(code?: number): void
  inCall(): boolean
}

export interface GuestSocket {
  state: SocketState
  onStatus: (fn: (status: GuestLiveStatus) => void) => () => void
  open(): void
  close(): void
}

/** What the page is told when a connection could not come back because the visit is over. */
export const VISIT_OVER: GuestLiveEvent = { type: 'guest_state', payload: { can_write: false, can_react: false, can_speak: false, ended: 'over' } }

export function createGuestSocket(me: GuestMe, hooks: GuestSocketHooks): GuestSocket {
  const state = createSocketState()
  const listeners = new Set<(status: GuestLiveStatus) => void>()
  const tell = (status: GuestLiveStatus) => { for (const fn of [...listeners]) fn(status) }
  let open = false
  state.host = {
    accountId: () => (open ? me.id : undefined),
    isAuthenticated: () => open,
    checkAuth: () => hooks.checkVisit(),
    url: guestWsUrl,
    opening: () => tell(state.hadConnection ? 'reconnecting' : 'connecting'),
    connected: () => tell('open'),
    resync: () => {},
    message: data => hooks.message(data),
    dropped: code => { hooks.dropped(code); tell('reconnecting') },
    inCall: () => hooks.inCall(),
    closing: () => tell('closed')
  }
  installSocketRetry(state)
  return {
    state,
    onStatus: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    open: () => { open = true; openSocket(state) },
    close: () => { if (open) { open = false; closeSocket(state) } }
  }
}
