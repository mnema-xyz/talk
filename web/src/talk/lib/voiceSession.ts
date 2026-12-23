// Brings a page back into its Talk after it loaded again. A page that goes away
// during a call leaves a note for its own tab: the Talk, whose call it was, and
// whether the member was muted or deafened. The same tab reads it when it loads
// again and rejoins if the note is younger than RESUME_WINDOW_MS. The server
// keeps the member's seat for the same window (ws.DefaultVoiceGrace).
//
// Only this tab may come back by itself, so the note is in sessionStorage, which
// no other tab reads, and it is written at the moment the page goes away, never
// while the call runs: a tab the member duplicates copies sessionStorage and
// finds nothing in it. A page that crashed left no note, so the member joins again.
//
// The member may have gone on in another tab since: every join leaves an id of
// its own in localStorage, which all tabs share, a page in a call leaves a new
// one as it goes away, and a note counts only while its id is still the last one.

export const STORAGE_KEY = 'mnema.voice.session'
/** The last join of a Talk in any tab of this browser. */
export const LAST_JOIN_KEY = 'mnema.voice.last-join'
export const RESUME_WINDOW_MS = 30_000

/** Whose call it is (null outside a sign-in) and how the member had set their sound. */
export interface CallSelf { user: string | null; muted: boolean; deafened: boolean }
export interface CallNote extends CallSelf { channelId: string }

function storage() {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

function storageBlocked(): void {
  // Storage full or blocked: resuming simply won't happen.
}

export function save(channelId: string, self: CallSelf, join: string | null = null, now = Date.now()) {
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify({ ...self, channelId, join, ts: now }))
  } catch {
    storageBlocked()
  }
}

function clear() {
  try {
    storage()?.removeItem(STORAGE_KEY)
  } catch {
    storageBlocked()
  }
}

function lastJoin(): string | null {
  try {
    return window.localStorage.getItem(LAST_JOIN_KEY)
  } catch {
    return null
  }
}

function forgetLastJoin() {
  try {
    window.localStorage.removeItem(LAST_JOIN_KEY)
  } catch {
    storageBlocked()
  }
}

/** Tells the notes of all tabs that the member is in a call from now on that is not theirs; returns the id of this join. */
function noteJoin(): string {
  const join = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  try {
    window.localStorage.setItem(LAST_JOIN_KEY, join)
  } catch {
    // Full storage: the id of an earlier join must not stay, a note of that join would count again.
    forgetLastJoin()
  }
  return join
}

function readNote(): unknown {
  try {
    return JSON.parse(storage()?.getItem(STORAGE_KEY) || 'null')
  } catch {
    return null
  }
}

function noteFields(entry: unknown): (CallNote & { ts: number; join: string | null }) | null {
  if (!entry || typeof entry !== 'object') return null
  const { channelId, ts, join, user, muted, deafened } = entry as Record<string, unknown>
  if (typeof channelId !== 'string' || typeof ts !== 'number') return null
  // Anything but a clear "open" counts as muted: a note that cannot be read never opens a microphone.
  return {
    channelId, ts,
    user: typeof user === 'string' ? user : null,
    // A note of 3.3.35 names no join: it counts until a page of a later version joins.
    join: typeof join === 'string' ? join : null,
    muted: muted !== false, deafened: deafened !== false
  }
}

/** The call this tab was in when it went away, or null if none, too long ago, or left behind for a call in another tab. Stale notes are removed. */
export function recent(now = Date.now(), windowMs = RESUME_WINDOW_MS): CallNote | null {
  const note = noteFields(readNote())
  const age = note ? now - note.ts : -1
  if (!note || age < 0 || age > windowMs || note.join !== lastJoin()) {
    clear()
    return null
  }
  const { channelId, user, muted, deafened } = note
  return { channelId, user, muted, deafened }
}

let onPageHide: (() => void) | null = null

/** From now on this page is in channelId: it leaves the note when it goes away. `self` is asked at that moment. */
export function track(channelId: string, self: () => CallSelf) {
  forget()
  noteJoin()
  // Noted again as the page goes away: a join that another tab tried meanwhile, and lost, does not cost this one its return.
  onPageHide = () => save(channelId, self(), noteJoin())
  window.addEventListener('pagehide', onPageHide)
  // Back from the browser's back/forward cache the call runs on, and the note would keep an old choice: a crash later must not find it.
  window.addEventListener('pageshow', clear)
}

/** The call ended: nothing brings this tab back into it. */
export function forget() {
  if (onPageHide) window.removeEventListener('pagehide', onPageHide)
  window.removeEventListener('pageshow', clear)
  onPageHide = null
  clear()
}
