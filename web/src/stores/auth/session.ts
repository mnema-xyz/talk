import type { ComputedRef, Ref } from 'vue'
import { computed, onScopeDispose, ref } from 'vue'
import { onUnauthorized, type ApiError } from '../../shared/lib/api'
import { clearAllDrafts, suspendDrafts } from '../../chat/lib/drafts'
import type { User } from '../../types/domain'

/** Only the server's positive word keeps the drafts: the session ended by age or inactivity alone (header Mnema-Session-State: expired). No header, another value or an older server: treated as ended on purpose. */
function sessionRanOut(error: ApiError): boolean {
  return error.sessionState === 'expired'
}

/**
 * What the auth store tracks about the session. A response belongs to the
 * session that started its request: every generation change drops the 401
 * listener of the one before, so old requests' captured callbacks are harmless.
 */
interface SessionState {
  generation: number
  unauthorizedGeneration: number | null
  cookieRequests: Promise<void>
  cookieAccountId: string | null | undefined
  removeUnauthorized: () => boolean
}

type SessionSnapshot = { generation: number; userId: string | null }

export interface SessionCore {
  s: SessionState
  /** How many sessions the server started for this page (sign-in, registration, password change). What belongs to one session, like push on this device, begins again with each. */
  newSessions: Ref<number>
  /** The signed-in account; null once nobody is; undefined while that is not known (the page was just opened, or the server cannot be reached). */
  account: ComputedRef<string | null | undefined>
  /** Nobody is signed in any more. */
  dropUser(): void
  advanceSession(): number
  sessionSnapshot(): SessionSnapshot
  isCurrentSession(snapshot: SessionSnapshot): boolean
  clearMismatchedCookieAccount(session: SessionSnapshot): void
  queueCookieRequest<T>(request: () => Promise<T>): Promise<T>
}

/** Starts the first session generation and ends it with the store's scope. */
export function createSessionCore(user: Ref<User | null>): SessionCore {
  const s: SessionState = {
    generation: 0,
    unauthorizedGeneration: null,
    cookieRequests: Promise.resolve(),
    cookieAccountId: undefined,
    removeUnauthorized: () => false
  }

  const newSessions = ref(0)
  const signedOut = ref(false)
  const account = computed(() => user.value?.id ?? (signedOut.value ? null : undefined))

  function dropUser() {
    user.value = null
    signedOut.value = true
  }

  function advanceSession() {
    s.generation++
    s.unauthorizedGeneration = null
    s.removeUnauthorized()
    const generation = s.generation
    s.removeUnauthorized = onUnauthorized(error => {
      // api invokes a request snapshot only while this exact callback is
      // still registered; every generation change removes it synchronously.
      advanceSession()
      s.unauthorizedGeneration = generation
      // A session that ran out by age or inactivity keeps the drafts for the account's next sign-in; any other end does not.
      // Messages waiting to be sent stay stored either way: the word "expired" gets lost on ordinary paths (a proxy that
      // drops the header, a cookie that is gone), and a message that silently disappears is never noticed.
      const expired = sessionRanOut(error)
      if (expired) suspendDrafts()
      dropUser()
      if (!expired) clearAllDrafts()
    })
    return s.generation
  }

  function sessionSnapshot(): SessionSnapshot {
    return { generation: s.generation, userId: user.value?.id ?? null }
  }

  function isCurrentSession(snapshot: SessionSnapshot) {
    return snapshot.generation === s.generation && snapshot.userId === (user.value?.id ?? null)
  }

  function clearMismatchedCookieAccount(session: SessionSnapshot) {
    // An earlier queued sign-in may have set a different cookie while its
    // UI result was superseded. A failed newest intent must not retain the
    // previous account's UI; a fresh /me can establish the actual session.
    if (isCurrentSession(session) && s.cookieAccountId !== undefined && s.cookieAccountId !== session.userId) {
      advanceSession()
      dropUser()
      clearAllDrafts()
    }
  }

  // Cookie-changing responses must arrive in invocation order too: a late
  // logout must not clear a newer login's HttpOnly cookie.
  function queueCookieRequest<T>(request: () => Promise<T>): Promise<T> {
    const pending = s.cookieRequests.then(request)
    s.cookieRequests = pending.then(() => {}, () => {})
    return pending
  }

  advanceSession()
  onScopeDispose(() => {
    s.generation++
    s.removeUnauthorized()
  })

  return { s, newSessions, account, dropUser, advanceSession, sessionSnapshot, isCurrentSession, clearMismatchedCookieAccount, queueCookieRequest }
}
