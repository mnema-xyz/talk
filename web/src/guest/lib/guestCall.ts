// The microphone and the sound of a guest in a Talk, as the page sees them. The
// call itself is the members' one (guest/call) and only loaded in a Talk:
// nothing here may import it.

export type GuestMicState =
  | 'idle'
  | 'prompting'
  | 'granted'
  | 'denied'
  | 'in_app_blocked'
  | 'listen_only'

export interface GuestCallSnapshot {
  micState: GuestMicState
  muted: boolean
  deafened: boolean
  /** What the call has to say at the moment, '' for nothing. */
  notice: string
  /** The browser plays nothing until the guest clicks. */
  soundBlocked: boolean
}

export interface GuestCallClient {
  readonly state: GuestCallSnapshot
  subscribe: (fn: (snapshot: GuestCallSnapshot) => void) => () => void
  detectEnvironment: () => GuestMicState
  requestMicrophone: () => Promise<GuestMicState>
  chooseListenOnly: () => void
  toggleMute: () => void
  toggleDeafen: () => void
  resumeSound: () => void
  leave: () => void
}

// Known mobile in-app browsers whose webviews deny or omit microphone access.
const IN_APP_UA = /\b(FBAN|FBAV|Instagram|Line\/|MicroMessenger|Snapchat|TikTok|BytedanceWebview|Musical_ly|Twitter|LinkedInApp)\b/i

/** True when the browser environment is a known in-app webview or lacks getUserMedia. */
export function isInAppWithoutMic(nav: { userAgent?: string; mediaDevices?: { getUserMedia?: unknown } } | undefined): boolean {
  if (!nav) return false
  if (typeof nav.userAgent === 'string' && IN_APP_UA.test(nav.userAgent)) return true
  return typeof nav.mediaDevices?.getUserMedia !== 'function'
}

/** Deterministic fixture call client for tests and static state previews. */
export function createFixtureGuestCall(
  initial: Partial<GuestCallSnapshot> = {},
  grantResult: GuestMicState = 'granted'
): GuestCallClient {
  const listeners = new Set<(s: GuestCallSnapshot) => void>()
  let snapshot: GuestCallSnapshot = {
    micState: initial.micState ?? 'idle',
    muted: initial.muted ?? true,
    deafened: initial.deafened ?? false,
    notice: initial.notice ?? '',
    soundBlocked: initial.soundBlocked ?? false
  }
  const update = (patch: Partial<GuestCallSnapshot>) => {
    snapshot = { ...snapshot, ...patch }
    for (const fn of [...listeners]) fn(snapshot)
  }
  return {
    get state() { return snapshot },
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    detectEnvironment: () => snapshot.micState,
    async requestMicrophone() {
      update({ micState: grantResult, muted: grantResult !== 'granted' })
      return grantResult
    },
    chooseListenOnly: () => update({ micState: 'listen_only', muted: true }),
    toggleMute: () => {
      if (snapshot.micState !== 'granted') return
      const muted = !snapshot.muted
      update({ muted, ...(muted ? {} : { deafened: false }) })
    },
    toggleDeafen: () => {
      const deafened = !snapshot.deafened
      update({ deafened, muted: deafened ? true : snapshot.muted })
    },
    resumeSound: () => update({ soundBlocked: false }),
    leave: () => update({ micState: 'idle', muted: true, deafened: false })
  }
}
