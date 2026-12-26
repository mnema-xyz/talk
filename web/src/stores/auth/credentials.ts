import type { Ref } from 'vue'
import { api, ApiError } from '../../shared/lib/api'
import { releaseThisDevice } from '../../shared/lib/webPush'
import { within } from '../../shared/lib/within'
import { resetNotifyPreview } from '../../shared/lib/notifyPreview'
import { clearBellOffers } from '../talkNoticeMemory'
import { clearAllDrafts, beginDraftSession } from '../../chat/lib/drafts'
import { clearStoredOutbox } from '../chat/outboxStorage'
import { decodeUser, decodeUserEnvelope, type User } from '../../types/domain'
import { decodeAuthTwoFactorLoginResult, isAuthTwoFactorChallenge, type AuthSecurityNotice } from '../../types/rest'
import type { Decoder } from '../../types/validation'
import { isRecord } from '../../types/validation'
import { t } from '../../i18n'
import type { SessionCore } from './session'

interface AuthDeps {
  core: SessionCore
  user: Ref<User | null>
  applyAccountLocale: () => void
}

// Set from the click on "sign out" until the server has heard of it. Only the server can end the session and take its
// cookie away: without this, a reload after a sign-out it did not hear of would be signed in again, push included.
const SIGN_OUT_OWED_KEY = 'mnema.signout'
const SIGN_OUT_FIRST_LIMIT_MS = 5000

function signOutOwed(): boolean {
  try { return localStorage.getItem(SIGN_OUT_OWED_KEY) !== null } catch { return false }
}

function oweSignOut(owed: boolean): void {
  try {
    if (owed) localStorage.setItem(SIGN_OUT_OWED_KEY, '1')
    else localStorage.removeItem(SIGN_OUT_OWED_KEY)
  } catch { /* storage blocked: the sign-out is only tried once */ }
}

/** Ends the browser's session on the server; a session that is gone already is no error there. Sent at once and past the end of the page. */
async function tellSignOut(shouldNotifyUnauthorized: () => boolean = () => false): Promise<void> {
  try {
    await api('/api/auth/logout', { method: 'POST', keepalive: true, shouldNotifyUnauthorized })
  } catch (error) {
    if (isRecord(error) && error['status'] === 401) oweSignOut(false) // no such session any more
    throw error
  }
  oweSignOut(false)
}

function isUnauthorizedSession(s: SessionCore['s'], session: ReturnType<SessionCore['sessionSnapshot']>): boolean {
  return s.unauthorizedGeneration === session.generation && s.generation === session.generation + 1
}

function handleCheckAuthError(err: unknown, s: SessionCore['s'], session: ReturnType<SessionCore['sessionSnapshot']>): boolean | null {
  if (isRecord(err) && err['status'] === 401) {
    // api already invalidated the current generation before rejecting.
    return isUnauthorizedSession(s, session) ? false : null
  }
  return null
}

function applyCurrentUser(
  currentUser: User,
  session: ReturnType<SessionCore['sessionSnapshot']>,
  deps: AuthDeps
): void {
  const { core, user, applyAccountLocale } = deps
  core.s.cookieAccountId = currentUser.id
  if (currentUser.id !== session.userId) core.advanceSession()
  user.value = currentUser
  beginDraftSession(currentUser.id)
  applyAccountLocale()
}

/**
 * Asks the server who is logged in. Returns true (signed in), false (no or
 * revoked session: the user is cleared) or null when the server could not
 * answer (offline, restarting): the user is kept so a redeploy or a network
 * blip never logs anyone out.
 */
async function checkAuth(deps: AuthDeps) {
  const { core } = deps
  const session = core.sessionSnapshot()
  try {
    await core.s.cookieRequests
    if (!core.isCurrentSession(session)) return null
    if (signOutOwed()) await tellSignOut().catch((error: unknown) => { if (signOutOwed()) throw error })
    const currentUser = await api('/api/auth/me', {
      decode: decodeUser,
      shouldNotifyUnauthorized: () => core.isCurrentSession(session)
    })
    if (!core.isCurrentSession(session)) return null
    applyCurrentUser(currentUser, session, deps)
    return true
  } catch (err) {
    return handleCheckAuthError(err, core.s, session)
  }
}

/**
 * What a sign-in answered: a session for a user (with a security notice when
 * wrong second-factor codes were entered since the last sign-in), or, for an
 * account with two-factor sign-in, a challenge that POST /api/auth/login/2fa
 * finishes. A challenge sets no cookie and changes no session state.
 */
export type SignInOutcome =
  | { kind: 'user'; user: User; notice: AuthSecurityNotice | null }
  | { kind: 'challenge'; challenge: string }

const decodePasswordStep: Decoder<SignInOutcome> = value =>
  isAuthTwoFactorChallenge(value)
    ? { kind: 'challenge', challenge: value.challenge }
    : { kind: 'user', user: decodeUserEnvelope(value).user, notice: null }

const decodeSecondStep: Decoder<SignInOutcome> = value => {
  const result = decodeAuthTwoFactorLoginResult(value)
  return { kind: 'user', user: result.user, notice: result.security_notice ?? null }
}

const decodeRegistration: Decoder<SignInOutcome> = value => ({ kind: 'user', user: decodeUserEnvelope(value).user, notice: null })

/** Login and registration: both set the session cookie and make the answered user the signed-in one. */
async function establishSession({ core, user, applyAccountLocale }: AuthDeps, path: string, json: object, ownNotification: boolean, decode: Decoder<SignInOutcome>): Promise<SignInOutcome> {
  const { s, advanceSession, sessionSnapshot, isCurrentSession, clearMismatchedCookieAccount, queueCookieRequest } = core
  advanceSession()
  const session = sessionSnapshot()
  return queueCookieRequest(async () => {
    // The session somebody left behind ends first; without the server the sign-in itself says so.
    if (signOutOwed()) await within(tellSignOut(), SIGN_OUT_FIRST_LIMIT_MS, undefined).catch(() => {})
    try {
      const data = await api(path, {
        method: 'POST',
        decode,
        ...(ownNotification ? { shouldNotifyUnauthorized: () => isCurrentSession(session) } : {}),
        json
      })
      if (data.kind === 'challenge') return data
      oweSignOut(false) // the cookie is this account's now
      s.cookieAccountId = data.user.id
      if (isCurrentSession(session)) {
        advanceSession()
        user.value = data.user
        beginDraftSession(data.user.id)
        core.newSessions.value++
        applyAccountLocale()
      }
      return data
    } catch (err) {
      clearMismatchedCookieAccount(session)
      throw err
    }
  })
}

async function changePassword({ core }: AuthDeps, currentPassword: string, newPassword: string, code = '') {
  const { s, advanceSession, sessionSnapshot, isCurrentSession, queueCookieRequest } = core
  const requestedSession = sessionSnapshot()
  await queueCookieRequest(async () => {
    // An earlier queued login may have changed the cookie's account. Never
    // send this account's password change against a replacement session.
    if (!isCurrentSession(requestedSession) || (s.cookieAccountId !== undefined && s.cookieAccountId !== requestedSession.userId)) {
      throw new ApiError(401, 'UNAUTHORIZED', t('errors.code.UNAUTHORIZED'))
    }
    advanceSession()
    const session = sessionSnapshot()
    await api('/api/auth/password', {
      method: 'PUT',
      shouldNotifyUnauthorized: () => isCurrentSession(session),
      json: { current_password: currentPassword, new_password: newPassword, ...(code ? { code } : {}) }
    })
    if (isCurrentSession(session)) {
      advanceSession()
      core.newSessions.value++
    }
  })
}

async function logout({ core }: AuthDeps) {
  const { s, advanceSession, dropUser, sessionSnapshot, isCurrentSession, queueCookieRequest } = core
  advanceSession()
  dropUser()
  oweSignOut(true)
  resetNotifyPreview()
  // Unsent messages stay on this device only while the account is signed in.
  clearAllDrafts()
  clearStoredOutbox()
  clearBellOffers()
  const session = sessionSnapshot()
  // This browser must not keep receiving the account's messages once someone else may sign in here, whatever the server answers.
  const released = releaseThisDevice()
  await queueCookieRequest(async () => {
    try {
      await tellSignOut(() => isCurrentSession(session))
      s.cookieAccountId = null
    } finally {
      await released // the next sign-in waits for it, so it cannot end the next account's push
    }
  })
}

/** Sign-in, sign-out and the session check, bound to the store's session. */
export function createAuthActions(deps: AuthDeps) {
  const { core } = deps
  return {
    checkAuth: () => checkAuth(deps),
    login: (username: string, password: string) =>
      establishSession(deps, '/api/auth/login', { username, password }, false, decodePasswordStep),
    secondStep: (challenge: string, code: string) =>
      establishSession(deps, '/api/auth/login/2fa', { challenge, code }, false, decodeSecondStep),
    register: async (username: string, displayName: string, password: string, inviteCode: string) => {
      const outcome = await establishSession(deps, '/api/auth/register',
        { username, display_name: displayName, password, invite_code: inviteCode }, true, decodeRegistration)
      return outcome.kind === 'user' ? outcome.user : null
    },
    changePassword: (currentPassword: string, newPassword: string, code = '') => changePassword(deps, currentPassword, newPassword, code),
    logout: () => logout(deps),
    resetLocalSession() {
      core.advanceSession()
      core.dropUser()
      resetNotifyPreview()
      clearAllDrafts()
      clearStoredOutbox()
      clearBellOffers()
      core.s.cookieAccountId = undefined
    }
  }
}
