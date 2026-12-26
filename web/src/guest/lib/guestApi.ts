// Standalone HTTP client for /api/guest/* and public /api/health.
// Never imports the member API client (or its 600 kB locale files) and never
// places the link code into URLs, logs or thrown error messages.
import type {
  GuestChallenge,
  GuestCheckAnswer,
  GuestMe,
  GuestWaitAnswer,
  GuestchatMessage,
  GuestchatReactions
} from '../../types/rest'
import { isRecord, type Decoder } from '../../types/validation'
import {
  decodeChallenge,
  decodeCheckAnswer,
  decodeEntry,
  decodeGuestHealth,
  decodeMe,
  decodeMessage,
  decodeReactions
} from './guestDecoders'
import { t } from './guestI18n'

export class GuestApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly rawMessage: string,
    message: string,
    readonly retryAfter: number | null = null
  ) {
    super(message)
    this.name = 'GuestApiError'
  }
}

export interface GuestHealthInfo {
  communityName: string
  communityIcon: string
  guestsOpen: boolean
}

export interface GuestApi {
  fetchHealth: (signal?: AbortSignal) => Promise<GuestHealthInfo | null>
  getMe: (signal?: AbortSignal) => Promise<GuestMe | null>
  createChallenge: (signal?: AbortSignal) => Promise<GuestChallenge>
  checkLink: (code: string, challenge: string, solution: number[], signal?: AbortSignal) => Promise<GuestCheckAnswer>
  /** The visit, or for a link that asks what to ask again with (askAgain). */
  enter: (ticket: string, name: string, rulesVersion: number, signal?: AbortSignal) => Promise<GuestMe | GuestWaitAnswer>
  askAgain: (wait: string, signal?: AbortSignal) => Promise<GuestMe | GuestWaitAnswer>
  askMembership: () => Promise<void>
  signUp: (username: string, password: string) => Promise<void>
  leave: () => Promise<void>
  listMessages: (opts?: { before?: string; limit?: number; signal?: AbortSignal }) => Promise<GuestchatMessage[]>
  postMessage: (text: string, opts?: { replyToId?: string | null; nonce?: string }) => Promise<GuestchatMessage>
  editMessage: (id: string, text: string) => Promise<GuestchatMessage>
  deleteMessage: (id: string) => Promise<void>
  toggleReaction: (id: string, emoji: string) => Promise<GuestchatReactions>
}

const EXACT_ERRORS: Readonly<Record<string, string>> = {
  'the rules have changed: read them again': 'guest.errors.rulesChanged',
  'the ticket is used or too old: check the link again': 'guest.errors.ticketOld',
  'you are a member here': 'guest.errors.isMember',
  'too many guests came in lately: try again later': 'guest.errors.tooManyNew',
  'nobody can let guests in yet': 'guest.errors.nobodyAnswers',
  'this post is locked': 'guest.errors.postLocked',
  'this name is reserved': 'guest.errors.nameInvalid',
  'somebody from this network is asking already: try again in a moment': 'guest.errors.askingAlready',
  'nobody allows you to become a member right now': 'guest.member.errors.notAllowed',
  'username is already taken': 'guest.member.errors.usernameTaken',
  'this username is reserved': 'guest.member.errors.usernameReserved',
  'guest links are paused for now: try again later': 'guest.member.errors.paused',
  'sign-ups are paused for now: try again later': 'guest.member.errors.paused'
}

function parseWaitSeconds(raw: string): number | null {
  const m = /^(?:slow mode: wait|too many requests: retry in) (\d+) s/.exec(raw)
  return m ? Number(m[1]) : null
}

/** Translates a server error body into calm guest copy without leaking internals. */
export function translateGuestError(status: number, code: string, raw: string, fallbackKey = 'guest.errors.unknown'): string {
  const exact = EXACT_ERRORS[raw]
  if (exact) return t(exact)
  if (/^\d+ guests from this network are here already$/.test(raw)) return t('guest.errors.tooManyFromNetwork')
  if (raw.startsWith('username must be')) return t('guest.member.errors.usernameFormat')
  if (raw.startsWith('password must be')) return t(raw.includes('at most') ? 'guest.member.errors.passwordLong' : 'guest.member.errors.passwordShort')
  const wait = parseWaitSeconds(raw)
  if (raw.startsWith('slow mode:') && wait !== null) return t('guest.errors.slowMode', { seconds: wait }) // i18n-ignore: matches the server's English sentence
  if (code === 'RATE_LIMITED') return wait !== null ? t('guest.errors.rateLimitedWait', { seconds: wait }) : t('guest.errors.rateLimited')
  if (status === 400 && (raw.includes('name') || code === 'INVALID_INPUT')) return t('guest.errors.nameInvalid')
  return t(fallbackKey)
}

function extractError(body: unknown): { code: string; raw: string } {
  const err = isRecord(body) && isRecord(body['error']) ? body['error'] : null
  const code = typeof err?.['code'] === 'string' && err['code'].length <= 64 ? err['code'] : 'INTERNAL_ERROR'
  const raw = typeof err?.['message'] === 'string' ? err['message'].slice(0, 512) : ''
  return { code, raw }
}

function decodeMessageList(value: unknown): GuestchatMessage[] {
  if (!Array.isArray(value)) throw new Error('expected array')
  return value.map(item => decodeMessage(item))
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

async function sendJson<T>(
  fetchFn: FetchLike,
  path: string,
  opts: { method?: string; json?: unknown; signal?: AbortSignal; decode?: Decoder<T>; fallbackKey?: string; acceptStatus?: readonly number[] }
): Promise<T> {
  const headers: Record<string, string> = {}
  const init: RequestInit = { method: opts.method ?? 'GET', credentials: 'same-origin', headers }
  if (opts.signal) init.signal = opts.signal
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(opts.json)
  }
  let res: Response
  try {
    res = await fetchFn(path, init)
  } catch (err) {
    if (isRecord(err) && err['name'] === 'AbortError') throw err
    throw new GuestApiError(0, 'NETWORK', '', t('guest.errors.network'))
  }
  if (res.status === 204) return undefined as T
  const body: unknown = await res.json().catch(() => null)
  const ok = (res.status >= 200 && res.status < 300) || opts.acceptStatus?.includes(res.status) === true
  if (!ok) {
    const { code, raw } = extractError(body)
    throw new GuestApiError(res.status, code, raw, translateGuestError(res.status, code, raw, opts.fallbackKey), parseWaitSeconds(raw))
  }
  return opts.decode ? opts.decode(body) : (body as T)
}

export function createGuestApi(fetchFn: FetchLike = (input, init) => fetch(input, init)): GuestApi {
  return {
    async fetchHealth(signal) {
      try {
        return await sendJson(fetchFn, '/api/health', {
          ...(signal ? { signal } : {}),
          acceptStatus: [503],
          decode: decodeGuestHealth
        })
      } catch {
        return null
      }
    },
    async getMe(signal) {
      try {
        return await sendJson(fetchFn, '/api/guest/me', { ...(signal ? { signal } : {}), decode: decodeMe })
      } catch (err) {
        if (err instanceof GuestApiError && (err.status === 401 || err.status === 404)) return null
        throw err
      }
    },
    createChallenge: (signal) =>
      sendJson(fetchFn, '/api/guest/challenge', { method: 'POST', ...(signal ? { signal } : {}), decode: decodeChallenge }),
    checkLink: (code, challenge, solution, signal) =>
      sendJson(fetchFn, '/api/guest/check', { method: 'POST', json: { code, challenge, solution }, ...(signal ? { signal } : {}), decode: decodeCheckAnswer }),
    enter: (ticket, name, rulesVersion, signal) =>
      sendJson(fetchFn, '/api/guest/enter', { method: 'POST', json: { ticket, name, rules_version: rulesVersion }, ...(signal ? { signal } : {}), decode: decodeEntry }),
    // 409 is an answer here too: the question is over, and its state says why.
    askAgain: (wait, signal) =>
      sendJson(fetchFn, '/api/guest/wait', { method: 'POST', json: { wait }, ...(signal ? { signal } : {}), acceptStatus: [409], decode: decodeEntry }),
    askMembership: () => sendJson(fetchFn, '/api/guest/membership', { method: 'POST', fallbackKey: 'guest.member.errors.askFailed' }),
    signUp: async (username, password) => {
      await sendJson(fetchFn, '/api/guest/signup', { method: 'POST', json: { username, password }, fallbackKey: 'guest.member.errors.failed' })
    },
    leave: () => sendJson(fetchFn, '/api/guest/leave', { method: 'POST' }),
    listMessages(opts = {}) {
      const qs = new URLSearchParams()
      if (opts.before) qs.set('before', opts.before)
      if (opts.limit) qs.set('limit', String(opts.limit))
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return sendJson(fetchFn, `/api/guest/messages${suffix}`, { ...(opts.signal ? { signal: opts.signal } : {}), decode: decodeMessageList, fallbackKey: 'guest.errors.loadFailed' })
    },
    postMessage: (text, opts = {}) =>
      sendJson(fetchFn, '/api/guest/messages', {
        method: 'POST',
        json: { text, ...(opts.replyToId ? { reply_to_id: opts.replyToId } : {}), ...(opts.nonce ? { nonce: opts.nonce } : {}) },
        decode: decodeMessage,
        fallbackKey: 'guest.errors.messageFailed'
      }),
    editMessage: (id, text) =>
      sendJson(fetchFn, `/api/guest/messages/${encodeURIComponent(id)}`, { method: 'PUT', json: { text }, decode: decodeMessage, fallbackKey: 'guest.errors.editFailed' }),
    deleteMessage: (id) =>
      sendJson(fetchFn, `/api/guest/messages/${encodeURIComponent(id)}`, { method: 'DELETE', fallbackKey: 'guest.errors.deleteFailed' }),
    toggleReaction: (id, emoji) =>
      sendJson(fetchFn, `/api/guest/messages/${encodeURIComponent(id)}/reactions`, { method: 'POST', json: { emoji }, decode: decodeReactions, fallbackKey: 'guest.errors.reactFailed' })
  }
}
