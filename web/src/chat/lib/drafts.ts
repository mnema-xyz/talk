import { shallowRef } from 'vue'
import { clampChars } from '../../shared/lib/textLength'
import { forgetChoices } from './roundMemory'
import { clearOtherAccountsOutbox } from '../../stores/chat/outboxStorage'

// Unsent composer text per channel and thread, kept in this browser only
// (localStorage, one record per account) so it survives switching and
// reloading. It is never sent to the server and is removed on sign-out, on
// account deletion, when another account signs in and when the server ends the
// session on purpose; a session that merely ran out keeps it for the same
// account's next sign-in (suspendDrafts). Every storage access tolerates blocked or full storage.
//
// Tabs agree on when a session ends: signing in stores a session token next to
// the drafts; signing out leaves an empty mark there and tells the other tabs
// (BroadcastChannel, with the storage event as fallback). A tab that sees the
// mark, or a token that names another account, stops writing and forgets its
// drafts, so a stale tab cannot bring a draft back after sign-out. A missing
// token is a cleared or a full storage and ends nothing.

/** Who a draft replies to: just enough to show the "Replying to" strip and send the id. */
export interface DraftReply { id: string; display_name?: string | undefined; username?: string | undefined; is_guest?: boolean | undefined }
export interface Draft { text: string; reply: DraftReply | null }

export const DRAFT_KEY_PREFIX = 'mnema.drafts.'
/** The server rejects longer messages anyway. */
export const MAX_DRAFT_TEXT = 4000
export const MAX_DRAFTS = 50

type Stored = Draft & { at: number }
type Items = Record<string, Stored>

/** Not under DRAFT_KEY_PREFIX: removing drafts must not remove the token by accident. */
export const DRAFT_SESSION_KEY = 'mnema.draftsession'
/** When the session ran out (ms), written once per expiry, so that drafts left waiting for a sign-in do not wait for ever. */
export const DRAFT_SUSPENDED_KEY = 'mnema.draftsuspended'
/** Drafts of an account whose session ran out are offered again for this long. */
export const DRAFT_SUSPENDED_MAX_MS = 7 * 24 * 60 * 60 * 1000
const CHANNEL_NAME = 'mnema.drafts'

const state = shallowRef<{ uid: string | null; items: Items }>({ uid: null, items: {} })

// This tab's session token (null until a sign-in or restore began one) and
// whether it learned that the session ended.
let session: string | null = null
let ended = false

/** The token in storage, null when there is none, undefined when storage is blocked. */
function storedSession(): string | null | undefined {
  try { return localStorage.getItem(DRAFT_SESSION_KEY) } catch { return undefined }
}

/** What a sign-out leaves in storage. Nothing there at all is a cleared or a full storage, which ends nobody's session. */
const SIGNED_OUT = ''

/** Whether what storage holds says that this tab's sign-in is over: signed out, or another account's token. */
function endedBy(stored: string | null | undefined): boolean {
  if (typeof stored !== 'string') return false
  return session === null ? stored !== SIGNED_OUT : !stored.startsWith(session.slice(0, session.indexOf(':') + 1))
}

/** False once the session this tab belongs to was ended or replaced elsewhere. */
function sessionAlive(): boolean {
  if (ended) return false
  if (endedBy(storedSession())) endSession()
  return !ended
}

const endListeners = new Set<() => void>()

/** Calls back when this tab learns that its session ended or was replaced elsewhere (the unsent outbox follows the same rule). Returns the way to stop listening. */
export function onDraftSessionEnd(listener: () => void): () => void {
  endListeners.add(listener)
  return () => { endListeners.delete(listener) }
}

/** False once the session this tab belongs to was ended or replaced in another tab. */
export function draftSessionAlive(): boolean {
  return sessionAlive()
}

/**
 * Whether another account signed in in this browser since. A new sign-in of the
 * same account, a cleared or a full storage is none: that member may go on sending.
 */
export function otherAccountSignedIn(uid: string | undefined): boolean {
  const stored = storedSession()
  return !!uid && !!stored && !stored.startsWith(`${uid}:`)
}

// The account whose session ran out (not ended): its drafts stay in storage for its next sign-in.
let suspendedFor: string | null = null
const expiredListeners = new Set<() => void>()

/** Calls back when the session ran out by itself, before the account is dropped; the unsent outbox follows the same rule. Returns the way to stop listening. */
export function onDraftSessionExpired(listener: () => void): () => void {
  expiredListeners.add(listener)
  return () => { expiredListeners.delete(listener) }
}

/** True while this account's drafts wait for it to sign in again after its session ran out: a composer may still save its last text. */
export function draftsSuspendedFor(uid: string): boolean {
  return suspendedFor === uid
}

/**
 * The session ran out (it was not signed out and the server did not end it): the
 * drafts stay in this browser, bound to the account, and come back when the same
 * account signs in again within a week. Another account's sign-in removes them
 * (beginDraftSession). Every page opened without a sign-in comes here again: the
 * week counts from the first time, and once it is over the drafts go from disk.
 */
export function suspendDrafts() {
  suspendedFor = state.value.uid ?? (session ?? storedSession())?.split(':')[0] ?? null
  expiredListeners.forEach(listener => listener())
  state.value = { uid: null, items: {} }
  const since = suspendedSince()
  if (since === null) {
    try { localStorage.setItem(DRAFT_SUSPENDED_KEY, String(Date.now())) } catch { /* storage blocked: nothing is kept anyway */ }
  } else if (weekIsOver(since)) clearAllDrafts()
}

function endSession() {
  ended = true
  unsaved = false
  refused.value = false
  state.value = { uid: null, items: {} }
  endListeners.forEach(listener => listener())
}

function newToken(uid: string) {
  return `${uid}:${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
}

function announceEnd() {
  try {
    const channel = new BroadcastChannel(CHANNEL_NAME)
    channel.postMessage('end')
    channel.close()
  } catch {
    // No BroadcastChannel: the storage event reaches the other tabs.
  }
}

function listen() {
  if (typeof window === 'undefined') return
  window.addEventListener('storage', event => {
    if (event.key === DRAFT_SESSION_KEY && session !== null && endedBy(event.newValue)) endSession()
  })
  try {
    new BroadcastChannel(CHANNEL_NAME).addEventListener('message', () => {
      if (session !== null && endedBy(storedSession())) endSession()
    })
  } catch {
    // No BroadcastChannel: the storage event is enough.
  }
}
listen()

export const channelDraftKey = (channelId: string) => `c:${channelId}`
export const threadDraftKey = (threadId: string) => `t:${threadId}`

function storageKey(uid: string) { return DRAFT_KEY_PREFIX + uid }

function asReply(value: unknown): DraftReply | null {
  if (!value || typeof value !== 'object') return null
  const { id, display_name, username, is_guest } = value as Record<string, unknown>
  if (typeof id !== 'string' || !id) return null
  return {
    id,
    ...(typeof display_name === 'string' ? { display_name: display_name.slice(0, 100) } : {}),
    ...(typeof username === 'string' ? { username: username.slice(0, 100) } : {}),
    ...(is_guest === true ? { is_guest } : {})
  }
}

function asStored(value: unknown): Stored | null {
  if (!value || typeof value !== 'object') return null
  const { text, reply, at } = value as Record<string, unknown>
  const draft = { text: typeof text === 'string' ? clampChars(text, MAX_DRAFT_TEXT) : '', reply: asReply(reply), at: typeof at === 'number' ? at : 0 }
  return draft.text || draft.reply ? draft : null
}

function read(uid: string): Items {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey(uid)) || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const items: Items = {}
    for (const [key, value] of Object.entries(parsed)) {
      const stored = asStored(value)
      if (stored) items[key] = stored
    }
    return items
  } catch {
    return {}
  }
}

// True while this tab holds drafts that storage does not: the last write failed
// (storage full or restricted) although reads still work.
let unsaved = false
// The same, readable by a watcher (`draftsAtRisk`).
const refused = shallowRef(false)

function write(uid: string, items: Items) {
  try {
    if (Object.keys(items).length === 0) localStorage.removeItem(storageKey(uid))
    else localStorage.setItem(storageKey(uid), JSON.stringify(items))
    unsaved = false
  } catch {
    // Storage blocked or full: drafts then live only until the page closes.
    unsaved = true
  }
  // Nothing is at risk once no draft is left, even when storage refused to forget the last one.
  refused.value = unsaved && Object.keys(items).length > 0
}

// Composers with typed text that is not written yet (a save waits for a pause in typing).
const pendingWrites = shallowRef<ReadonlySet<symbol>>(new Set())

/** A composer has text waiting to be written (`true`), or has written it (`false`). */
export function notePendingDraft(composer: symbol, pending: boolean) {
  if (pendingWrites.value.has(composer) === pending) return
  const next = new Set(pendingWrites.value)
  if (pending) next.add(composer)
  else next.delete(composer)
  pendingWrites.value = next
}

function current(uid: string): Items {
  if (!sessionAlive()) return {}
  if (state.value.uid !== uid) state.value = { uid, items: read(uid) }
  return state.value.items
}

/**
 * The account's drafts as storage holds them now, so a change made here never
 * drops (or revives) a draft another tab saved (or sent) since this tab last
 * looked. Without readable storage, or after a write storage refused, this tab's
 * own snapshot is the better base: storage holds older drafts than it does.
 */
function fresh(uid: string): Items {
  try {
    localStorage.getItem(storageKey(uid))
  } catch {
    return { ...current(uid) }
  }
  if (unsaved && state.value.uid === uid) return { ...current(uid) }
  return read(uid)
}

/** The newest MAX_DRAFTS drafts. */
function trimmed(items: Items): Items {
  const keys = Object.keys(items)
  if (keys.length <= MAX_DRAFTS) return items
  keys.sort((a, b) => (items[b]?.at ?? 0) - (items[a]?.at ?? 0))
  return Object.fromEntries(keys.slice(0, MAX_DRAFTS).map(key => [key, items[key] as Stored]))
}

export function getDraft(uid: string, key: string): Draft | null {
  const stored = current(uid)[key]
  return stored ? { text: stored.text, reply: stored.reply } : null
}

/** Reactive: true while the account has an unsent draft under the key. */
export function hasDraft(uid: string | null | undefined, key: string): boolean {
  const snapshot = state.value
  return !!uid && snapshot.uid === uid && key in snapshot.items
}

/**
 * Reactive: true while closing the page would lose a draft: text typed and
 * not written yet, or a draft storage refused. A draft in storage is safe: it
 * comes back after a reload.
 */
export function draftsAtRisk(): boolean {
  return refused.value || pendingWrites.value.size > 0
}

/** Stores the draft, or forgets it when it holds no text and no reply. */
export function setDraft(uid: string, key: string, draft: Draft | null) {
  if (!sessionAlive()) return
  const items = fresh(uid)
  const text = clampChars(draft?.text ?? '', MAX_DRAFT_TEXT)
  if (draft && (text.trim() || draft.reply)) items[key] = { text, reply: draft.reply, at: Date.now() }
  else delete items[key]
  const next = trimmed(items)
  state.value = { uid, items: next }
  write(uid, next)
}

/**
 * Forgets the drafts of channels that are gone (deleted, or no longer visible
 * to the account). Thread drafts are left alone: the channel list does not
 * say which threads exist.
 */
export function pruneChannelDrafts(uid: string, channelIds: ReadonlySet<string>) {
  if (!sessionAlive()) return
  const items = fresh(uid)
  const kept = Object.entries(items).filter(([key]) => !key.startsWith('c:') || channelIds.has(key.slice(2)))
  if (kept.length === Object.keys(items).length) { state.value = { uid, items }; return }
  state.value = { uid, items: Object.fromEntries(kept) }
  write(uid, state.value.items)
}

/**
 * A sign-in or restored session: joins the account's draft session (the one
 * another tab already began, or a new one) and removes the drafts of any other
 * account on this device.
 */
export function beginDraftSession(uid: string) {
  suspendedFor = null
  const lapsed = suspensionLapsed()
  try {
    const existing = localStorage.getItem(DRAFT_SESSION_KEY)
    session = existing?.startsWith(uid + ':') ? existing : newToken(uid)
    try {
      localStorage.setItem(DRAFT_SESSION_KEY, session)
    } catch {
      // A full storage: another account's token must not stay, it would name them.
      if (session !== existing) localStorage.removeItem(DRAFT_SESSION_KEY)
      localStorage.setItem(DRAFT_SESSION_KEY, session)
    }
  } catch {
    session = newToken(uid)
  }
  ended = false
  try {
    const own = storageKey(uid)
    const stale: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(DRAFT_KEY_PREFIX) && (key !== own || lapsed)) stale.push(key)
    }
    stale.forEach(key => localStorage.removeItem(key))
  } catch {
    // Storage blocked: nothing was kept.
  }
  clearOtherAccountsOutbox(uid)
  forgetChoices(uid)
  if (state.value.uid !== null && state.value.uid !== uid) state.value = { uid: null, items: {} }
}

/** When the session ran out, null without a usable mark (none, unreadable, or ahead of a clock that was set back). */
function suspendedSince(): number | null {
  try {
    const since = Number(localStorage.getItem(DRAFT_SUSPENDED_KEY))
    return since > 0 && since <= Date.now() ? since : null
  } catch {
    return null
  }
}

const weekIsOver = (since: number) => Date.now() - since > DRAFT_SUSPENDED_MAX_MS

/** Reads and forgets the mark of an expired session; true when it is older than the drafts may wait for the account. */
function suspensionLapsed(): boolean {
  const since = suspendedSince()
  try { localStorage.removeItem(DRAFT_SUSPENDED_KEY) } catch { /* storage blocked: there was no mark to read either */ }
  return since !== null && weekIsOver(since)
}

/** Sign-out and account deletion: every account's drafts leave this browser. */
export function clearAllDrafts() {
  suspendedFor = null
  unsaved = false
  refused.value = false
  state.value = { uid: null, items: {} }
  const hadSession = session !== null || !!storedSession()
  session = null
  ended = false
  // The other tabs tell a sign-out from a cleared storage by this mark. A storage that takes none loses the token.
  try { if (hadSession) localStorage.setItem(DRAFT_SESSION_KEY, SIGNED_OUT) } catch { try { localStorage.removeItem(DRAFT_SESSION_KEY) } catch { /* blocked: nothing was kept */ } }
  try {
    localStorage.removeItem(DRAFT_SUSPENDED_KEY)
    const stale: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(DRAFT_KEY_PREFIX)) stale.push(key)
    }
    stale.forEach(key => localStorage.removeItem(key))
  } catch {
    // Storage blocked: nothing was kept.
  }
  forgetChoices()
  if (hadSession) announceEnd()
}
