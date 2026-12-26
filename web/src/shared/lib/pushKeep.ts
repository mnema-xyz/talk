import { ref } from 'vue'
import { isApiError } from './api'
import { noteDeviceAccount } from './deviceAccount'
import { closeShownPushes, enablePush, loadConfig, pushOnThisDevice, readPushState, workerStarted, type EnableResult, type PushState } from './webPush'
import type { PushConfig } from '../../types/rest'

/**
 * Keeps push on once a member turned it on for this device. The server ties a
 * device to the session that registered it, so every new session (a sign-in, a
 * password change) starts without it, and a push service can drop a
 * subscription at any time. What the member chose is kept in this browser, per
 * account: only "on" for the same account brings push back, and never against
 * the browser's permission.
 */
type PushChoice = 'on' | 'off'

const KEY_PREFIX = 'mnema.push.'

function readPushChoice(accountId: string): PushChoice | null {
  try {
    const stored = localStorage.getItem(KEY_PREFIX + accountId)
    return stored === 'on' || stored === 'off' ? stored : null
  } catch {
    return null // storage blocked: nothing is remembered, so nothing comes back by itself
  }
}

/**
 * This device could receive push for the signed-in account and does not, and
 * the member has not turned it off here: they allowed notifications and may
 * believe they get them.
 */
export const pushMissing = ref(false)

// How often a member has said no to push here; one that comes while push is being turned on is about that.
let refusals = 0

/** Remembers that the member turned push on or off for this device. */
export function savePushChoice(accountId: string, choice: PushChoice): void {
  pushMissing.value = false
  if (choice === 'off') refusals++
  try {
    localStorage.setItem(KEY_PREFIX + accountId, choice)
  } catch { /* storage blocked: the choice holds for this session only */ }
  void noteDeviceAccount(now => now?.id === accountId ? { id: accountId, push: choice === 'on' } : null)
}

/**
 * The member turns push on for this device (call from a click), and that is
 * remembered. null when they signed out or said no meanwhile: nobody waits for
 * the answer any more.
 */
export async function turnPushOn(config: PushConfig, accountId: string, isSignedIn: () => boolean): Promise<EnableResult | null> {
  const before = refusals
  const wanted = () => isSignedIn() && refusals === before
  const result = await enablePush(config, wanted)
  if (!wanted()) return null
  if (result === 'enabled') savePushChoice(accountId, 'on')
  return result
}

/**
 * What to tell a member when something about push failed: the server's reason,
 * which is in their language, and never the browser's own English one.
 */
export function pushFailure(error: unknown, otherwise: string): string {
  return isApiError(error) ? error.message : otherwise
}

// The newest look at this device; an older one still under way changes nothing any more.
let latest = 0

export interface PushSession {
  accountId: string
  /** The session began just now, with a sign-in or a password change. */
  isNew: boolean
  /** Whether that session is still the one on screen. */
  isCurrent: () => boolean
}

/**
 * Looks whether this device receives push for the account, and turns it on
 * again where the member had it on: in a new session, or when the browser lost
 * its subscription. A device the member took off the list on another device
 * keeps its subscription in the browser, so it stays off until the next sign-in.
 */
export async function keepPush(session: PushSession): Promise<void> {
  const look = ++latest
  const isCurrent = () => look === latest && session.isCurrent()
  // First of all: from here on the worker shows this account's pushes and nobody else's.
  await noteDeviceAccount(now => {
    if (now?.id && now.id !== session.accountId) void closeShownPushes()
    return isCurrent() ? { id: session.accountId, push: readPushChoice(session.accountId) === 'on' } : null
  })
  await workerStarted()
  const state = await readPushState().catch(() => null)
  if (!isCurrent()) return
  pushOnThisDevice.value = state?.registered === true
  pushMissing.value = await stillMissing(session, state, isCurrent)
}

/** Turns push on again where the member had it on; true when it is off and they should know. */
async function stillMissing(session: PushSession, state: PushState | null, isCurrent: () => boolean): Promise<boolean> {
  if (!state) return false
  if (state.registered) {
    // Turned on before this browser remembered it.
    if (!readPushChoice(session.accountId)) savePushChoice(session.accountId, 'on')
    return false
  }
  const choice = () => readPushChoice(session.accountId)
  const wanted = () => isCurrent() && choice() === 'on'
  if (wanted() && (session.isNew || !state.subscribed)) {
    try {
      await enablePush(await loadConfig(), wanted)
    } catch (error) {
      console.warn('Push could not be turned on again:', error)
    }
  }
  return isCurrent() && !pushOnThisDevice.value && choice() !== 'off'
}

/**
 * The account is no longer signed in (undefined: the page was opened and nobody
 * is): the worker shows nothing from now on, what it has on show goes, and a
 * look still under way is over. Another tab may have signed somebody else in
 * meanwhile; theirs stays.
 */
export async function forgetPushSession(accountId?: string): Promise<void> {
  latest++
  pushOnThisDevice.value = false
  pushMissing.value = false
  let ended = false
  await noteDeviceAccount(now => {
    if (accountId && now?.id && now.id !== accountId) return null
    ended = true
    return { id: null, push: false }
  })
  if (ended) await closeShownPushes()
}
