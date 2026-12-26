import { decodeServerICEConfig } from '../../../types/rest'

// ICE servers come from the server (WEBRTC_STUN_URLS); empty by default so no
// third-party STUN server learns the user's IP
let servers: RTCIceServer[] = []
let source = '/api/webrtc/config'
let loaded: Promise<void> | null = null
// Set once the fetch settles: a request in flight is never replaced.
let loadedAt: number | null = null

// The TURN credential in the config is time-limited, so a tab that stays open
// for days must not keep using the one it got on its first join. A join reuses
// the config for this long and fetches a fresh one after that.
const MAX_AGE_MS = 60 * 60 * 1000

/** Where the config is read from: a guest has a route of their own. */
export function iceServersFrom(path: string) {
  source = path
}

export function iceServers() {
  return servers
}

/** True when the server offers a TURN relay, which carries media where UDP to the server is blocked. */
export function relayOffered() {
  return servers.some(server => [server.urls].flat().some(url => /^turns?:/i.test(url)))
}

// Loaded on a voice join rather than at import time, and again when the last
// one is older than MAX_AGE_MS.
//
// An answer without a TURN relay is never reused: the server withholds the
// relay from a member who may not join voice yet (permission withdrawn, rules
// pending, a transient error), so that answer goes stale the moment the member
// is allowed in. Each join refetches until a relay is on offer.
/** True when a fetched config is old enough that its TURN credential may have run out. */
export function iceServersExpired() {
  return loadedAt !== null && Date.now() - loadedAt >= MAX_AGE_MS
}

export function loadIceServers() {
  if (loaded && loadedAt !== null && (iceServersExpired() || !relayOffered())) loaded = null
  if (!loaded) {
    loadedAt = null
    const request: Promise<void> = fetch(source, { credentials: 'same-origin' })
      .then(async (res): Promise<unknown> => res.ok ? res.json() : null)
      .then(data => {
        if (data === null) {
          if (loaded === request) loaded = null
          return
        }
        servers = decodeServerICEConfig(data).ice_servers
        loadedAt = Date.now()
      })
      .catch(() => { if (loaded === request) loaded = null })
    loaded = request
  }
  return loaded
}

/** How long a join or a resume waits for the config before it goes on with what it has. */
export const ICE_WAIT_MS = 4000

/**
 * loadIceServers that gives up waiting after ICE_WAIT_MS: a stalled request
 * must not hold a call back. The caller then uses the servers it has (none
 * on a first join: the browser's defaults); a late answer only updates the
 * cache for the next one. Resolves true when the config arrived in time.
 */
export function loadIceServersWithin(ms = ICE_WAIT_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms) })
  return Promise.race([loadIceServers().then(() => true), limit]).finally(() => clearTimeout(timer))
}
