import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import * as webPush from '../shared/lib/webPush'
import { useAuthStore } from './auth'
import { api } from '../shared/lib/api'
import { locale, setLocale } from '../i18n'
import { userFixture } from '../test-fixtures.fixture'
import { DRAFT_KEY_PREFIX, beginDraftSession, clearAllDrafts, getDraft, hasDraft, setDraft } from '../chat/lib/drafts'
import type { User } from '../types/domain'
import { OFFER_DECLINED_MS, holdBellOffer, mayOfferBell } from './talkNoticeMemory'

function respond(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve(new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
}

function stubFetch(me: User) {
  const calls: [string, RequestInit & { body: string }][] = []
  const fn = vi.fn((url: RequestInfo | URL, init: RequestInit = {}) => {
    const options = { ...init, body: typeof init.body === 'string' ? init.body : '' }
    calls.push([String(url), options])
    if (url === '/api/auth/me') return respond(me)
    if (url === '/api/users/me/locale') return respond({ ...me, locale: JSON.parse(options.body).locale })
    return respond(null, 204)
  })
  vi.stubGlobal('fetch', fn)
  return calls
}

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('de')
})
afterEach(() => vi.unstubAllGlobals())

describe('auth locale', () => {
  it('uses the stored account language on session restore', async () => {
    const calls = stubFetch(userFixture({ locale: 'en' }))
    await useAuthStore().checkAuth()
    expect(locale.value).toBe('en')
    expect(calls.some(([u]) => u === '/api/users/me/locale')).toBe(false)
  })

  it('picks the browser language when none is stored and saves it', async () => {
    vi.stubGlobal('navigator', { language: 'en-GB' })
    const calls = stubFetch(userFixture({ locale: '' }))
    const auth = useAuthStore()
    await auth.checkAuth()
    expect(locale.value).toBe('en')
    await vi.waitFor(() => expect(auth.user?.locale).toBe('en'))
    const put = calls.find(([u]) => u === '/api/users/me/locale')
    expect(put?.[1].method).toBe('PUT')
    expect(JSON.parse(put?.[1].body ?? '{}')).toEqual({ locale: 'en' })
  })

  it('defaults to German for other browser languages', async () => {
    vi.stubGlobal('navigator', { language: 'fr-FR' })
    const calls = stubFetch(userFixture({ locale: '' }))
    setLocale('en')
    await useAuthStore().checkAuth()
    expect(locale.value).toBe('de')
    expect(JSON.parse(calls.find(([u]) => u === '/api/users/me/locale')?.[1].body ?? '{}')).toEqual({ locale: 'de' })
  })

  it('switches and stores the language from the account menu', async () => {
    const calls = stubFetch(userFixture({ locale: 'de' }))
    const auth = useAuthStore()
    await auth.checkAuth()
    await auth.changeLocale('en')
    expect(locale.value).toBe('en')
    expect(auth.user?.locale).toBe('en')
    expect(JSON.parse(calls.at(-1)?.[1].body ?? '{}')).toEqual({ locale: 'en' })
  })
})

describe('auth locale chosen before login', () => {
  it('beats the stored language and is saved', async () => {
    const { chooseLocale } = await import('../i18n')
    chooseLocale('en')
    const calls = stubFetch(userFixture({ locale: 'de' }))
    const auth = useAuthStore()
    await auth.checkAuth()
    expect(locale.value).toBe('en')
    await vi.waitFor(() => expect(auth.user?.locale).toBe('en'))
    expect(JSON.parse(calls.find(([u]) => u === '/api/users/me/locale')?.[1].body ?? '{}')).toEqual({ locale: 'en' })
  })
})

describe('authentication and account mutations', () => {
  afterEach(() => { vi.restoreAllMocks(); localStorage.clear() })

  it('registers through an invite, updates account fields and uploads an avatar', async () => {
    const member = userFixture({ locale: 'de' })
    const requests: Array<{ path: string; init: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL, init: RequestInit = {}) => {
      requests.push({ path: String(url), init })
      if (String(url).startsWith('/api/auth/')) {
        if (url === '/api/auth/register') return respond({ user: member })
        return respond(null, 204)
      }
      return respond({ ...member, display_name: 'New name', bio: 'New bio' })
    }))
    const auth = useAuthStore()
    expect(auth.isAuthenticated).toBe(false)
    expect(auth.isAdmin).toBe(false)
    expect(await auth.register('member', 'Name', 'test-only-password', 'synthetic-invite')).toEqual(member)
    expect(auth.isAuthenticated).toBe(true)
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({ username: 'member', display_name: 'Name', password: 'test-only-password', invite_code: 'synthetic-invite' })
    await auth.updateProfile({ displayName: 'New name', bio: 'New bio' })
    expect(auth.user?.display_name).toBe('New name')
    expect(JSON.parse(String(requests.find(r => r.path === '/api/users/me/profile')?.init.body))).toEqual({ display_name: 'New name', bio: 'New bio' })
    const file = new File(['synthetic'], 'avatar.png', { type: 'image/png' })
    await auth.uploadAvatar(file)
    expect(requests.find(r => r.path === '/api/users/me/avatar')?.init.body).toBeInstanceOf(FormData)
    const form = requests.find(r => r.path === '/api/users/me/avatar')?.init.body
    if (!(form instanceof FormData)) throw new Error('Expected avatar multipart form')
    expect(form.get('avatar')).toEqual(file)
    await auth.changePassword('old-test-password', 'new-test-password')
    expect(JSON.parse(String(requests.find(r => r.path === '/api/auth/password')?.init.body))).toEqual({ current_password: 'old-test-password', new_password: 'new-test-password' })
    await auth.logout()
    expect(auth.user).toBeNull()
  })

  it('counts the sessions this page started, not the ones it found', async () => {
    const member = userFixture({ locale: 'de' })
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/auth/password' || url === '/api/auth/logout') return respond(null, 204)
      return respond(url === '/api/auth/me' ? member : { user: member })
    }))
    const auth = useAuthStore()
    await auth.checkAuth()
    expect(auth.newSessions).toBe(0)
    await auth.changePassword('old-test-password', 'new-test-password')
    expect(auth.newSessions).toBe(1)
    await auth.logout()
    await auth.login('member', 'test-only-password')
    expect(auth.newSessions).toBe(2)
  })

  it('signs out at once, past the end of the page, and ends push here whether or not the server hears of it', async () => {
    const release = vi.spyOn(webPush, 'releaseThisDevice').mockReturnValue(new Promise(() => {}))
    const fetch = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) => Promise.reject(new TypeError('offline')))
    vi.stubGlobal('fetch', fetch)
    const auth = useAuthStore()
    auth.user = userFixture({ id: 'me' })
    void auth.logout().catch(() => {})
    expect([auth.user, auth.account]).toEqual([null, null])
    expect(release).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1)) // it does not wait for the browser to let go
    expect(fetch.mock.calls[0]).toMatchObject(['/api/auth/logout', { method: 'POST', keepalive: true }])
  })

  it('lets the next account sign in only once the browser has let go of the last one\'s push', async () => {
    let letGo: () => void = () => {}
    vi.spyOn(webPush, 'releaseThisDevice').mockReturnValue(new Promise(resolve => { letGo = resolve }))
    const next = userFixture({ username: 'next', locale: 'de' })
    const fetch = vi.fn((url: RequestInfo | URL) => url === '/api/auth/logout' ? respond(null, 204) : respond({ user: next }))
    vi.stubGlobal('fetch', fetch)
    const auth = useAuthStore()
    auth.user = userFixture({ id: 'me' })
    void auth.logout()
    const login = auth.login('next', 'test-only-password')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    await new Promise(resolve => setTimeout(resolve))
    expect(fetch.mock.calls.map(c => c[0])).toEqual(['/api/auth/logout'])
    letGo()
    await login
    expect(auth.user).toEqual(next)
  })

  describe('a sign-out the server did not hear of', () => {
    const member = userFixture({ locale: 'de' })
    let calls: string[]
    let online: boolean
    let cookie: boolean
    beforeEach(async () => {
      calls = []
      online = false
      cookie = true
      vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => {
        calls.push(String(url))
        if (!online) return Promise.reject(new TypeError('offline'))
        if (url === '/api/auth/logout') { cookie = false; return respond(null, 204) }
        if (url === '/api/auth/login') { cookie = true; return respond({ user: member }) }
        return cookie ? respond(member) : respond({ error: 'no session' }, 401)
      }))
      const auth = useAuthStore()
      auth.user = member
      await expect(auth.logout()).rejects.toThrow()
      calls = []
      setActivePinia(createPinia()) // the page is loaded again
    })

    it('is made up for before anybody is let in again', async () => {
      const auth = useAuthStore()
      expect(await auth.checkAuth()).toBeNull() // still out of reach: nobody is shown, and it stays owed
      online = true
      expect(await auth.checkAuth()).toBe(false)
      expect([auth.user, auth.account]).toEqual([null, null])
      expect(calls).toEqual(['/api/auth/logout', '/api/auth/logout', '/api/auth/me'])
      calls = []
      await auth.checkAuth()
      expect(calls).toEqual(['/api/auth/me']) // once
    })

    it('is made up for before the next sign-in, which it does not hold up', async () => {
      online = true
      const auth = useAuthStore()
      await auth.login('member', 'test-only-password')
      expect(calls).toEqual(['/api/auth/logout', '/api/auth/login'])
      calls = []
      expect(await auth.checkAuth()).toBe(true) // who has signed in stays signed in
      expect(calls).toEqual(['/api/auth/me'])
    })
  })

  it('does not take a server out of reach for "nobody is signed in"', async () => {
    const auth = useAuthStore()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    await auth.checkAuth()
    expect(auth.account).toBeUndefined()
    vi.stubGlobal('fetch', vi.fn(() => respond({ error: 'expired' }, 401)))
    await auth.checkAuth()
    expect(auth.account).toBeNull()
  })

  it('logs in an administrator and clears the session on unauthorized responses', async () => {
    const member = userFixture({ role: 'admin', locale: 'de' })
    const fetch = vi.fn().mockImplementation(() => respond({ user: member }))
    vi.stubGlobal('fetch', fetch)
    const auth = useAuthStore()
    expect(await auth.login('member', 'test-only-password')).toEqual({ kind: 'user', user: member, notice: null })
    expect(auth.isAdmin).toBe(true)
    fetch.mockImplementation(() => respond({ error: 'expired' }, 401))
    expect(await auth.checkAuth()).toBe(false)
    expect(auth.isAuthenticated).toBe(false)
  })

  it('retains the current account during transient outages and clears it if logout fails', async () => {
    const auth = useAuthStore()
    auth.user = userFixture()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
    expect(await auth.checkAuth()).toBeNull()
    expect(auth.user?.username).toBe('member')
    await expect(auth.logout()).rejects.toThrow()
    expect(auth.user).toBeNull()
  })

  it('rolls a failed language change back to the valid account language', async () => {
    const auth = useAuthStore()
    auth.user = userFixture({ locale: 'de' })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
    await expect(auth.changeLocale('en')).rejects.toThrow()
    expect(locale.value).toBe('de')
    auth.user = userFixture({ locale: '' })
    await expect(auth.changeLocale('en')).rejects.toThrow()
    expect(locale.value).toBe('en')
  })

  it('tolerates blocked storage and a failed initial locale persistence', async () => {
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked') })
    const fetch = vi.fn((url: RequestInfo | URL) => url === '/api/auth/me' ? respond(userFixture({ locale: '' })) : respond({ error: 'offline' }, 503))
    vi.stubGlobal('fetch', fetch)
    const auth = useAuthStore()
    expect(await auth.checkAuth()).toBe(true)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(auth.isAuthenticated).toBe(true)
  })
})

describe('runtime account input validation', () => {
  it('ignores unsupported language requests without changing the account or calling the server', async () => {
    const auth = useAuthStore()
    auth.user = userFixture({ locale: 'de' })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await Reflect.apply(auth.changeLocale, auth, ['unsupported'])
    expect(locale.value).toBe('de')
    expect(auth.user.locale).toBe('de')
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('unsent drafts', () => {
  it('leave this browser on sign-out and on local reset', async () => {
    localStorage.clear()
    clearAllDrafts()
    stubFetch(userFixture({ id: 'me' }))
    const auth = useAuthStore()
    auth.user = userFixture({ id: 'me' })
    setDraft('me', 'c:c1', { text: 'unsent', reply: null })
    await auth.logout()
    expect(hasDraft('me', 'c:c1')).toBe(false)
    expect(localStorage.getItem(`${DRAFT_KEY_PREFIX}me`)).toBeNull()

    auth.user = userFixture({ id: 'me' })
    setDraft('me', 'c:c1', { text: 'unsent', reply: null })
    auth.resetLocalSession()
    expect(localStorage.getItem(`${DRAFT_KEY_PREFIX}me`)).toBeNull()
  })
})

describe('held back bell offers', () => {
  it('leave this browser on sign-out and on local reset', async () => {
    localStorage.clear()
    stubFetch(userFixture({ id: 'me' }))
    const auth = useAuthStore()
    auth.user = userFixture({ id: 'me' })
    holdBellOffer('me', 'talk', OFFER_DECLINED_MS)
    await auth.logout()
    expect(mayOfferBell('me', 'talk')).toBe(true)

    holdBellOffer('me', 'talk', OFFER_DECLINED_MS)
    auth.resetLocalSession()
    expect(mayOfferBell('me', 'talk')).toBe(true)
  })
})

// A 401 on a signed-in page: the session ran out, or the server ended it.
describe('unsent drafts when the session ends by itself', () => {
  afterEach(() => { vi.useRealTimers() })

  async function unauthorized(header: string | null) {
    localStorage.clear()
    clearAllDrafts()
    const fn = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'authentication required' } }), {
      status: 401, headers: { 'Content-Type': 'application/json', ...(header ? { 'Mnema-Session-State': header } : {}) }
    })))
    vi.stubGlobal('fetch', fn)
    const auth = useAuthStore()
    auth.user = userFixture({ id: 'me' })
    beginDraftSession('me')
    setDraft('me', 'c:c1', { text: 'unsent', reply: null })
    localStorage.setItem('mnema.outbox.me.nonce1', '{}')
    expect(await auth.checkAuth()).toBe(false)
    expect(auth.user).toBeNull()
    return auth
  }

  it('keeps them for the same account when the session only ran out, and gives them back at its next sign-in', async () => {
    await unauthorized('expired')
    expect(localStorage.getItem(`${DRAFT_KEY_PREFIX}me`)).not.toBeNull()
    expect(localStorage.getItem('mnema.outbox.me.nonce1')).not.toBeNull()
    beginDraftSession('me')
    expect(getDraft('me', 'c:c1')?.text).toBe('unsent')
    expect(localStorage.getItem('mnema.outbox.me.nonce1')).not.toBeNull()
  })

  // The page is opened again without a sign-in: nobody is signed in, and the server still says "expired".
  async function openedAgainAfter(days: number) {
    vi.setSystemTime(Date.now() + days * 24 * 60 * 60 * 1000)
    setActivePinia(createPinia())
    expect(await useAuthStore().checkAuth()).toBe(false)
  }

  it('counts the week from the expiry, however often the page is opened in between', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await unauthorized('expired')
    await openedAgainAfter(3)
    await openedAgainAfter(3)
    expect(localStorage.getItem(`${DRAFT_KEY_PREFIX}me`)).not.toBeNull()
    vi.setSystemTime(Date.now() + 2 * 24 * 60 * 60 * 1000)
    beginDraftSession('me')
    expect(getDraft('me', 'c:c1')).toBeNull()
  })

  it('takes them from disk at the first visit after the week, without a sign-in', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await unauthorized('expired')
    for (let visit = 0; visit < 3; visit++) await openedAgainAfter(5)
    expect(localStorage.getItem(`${DRAFT_KEY_PREFIX}me`)).toBeNull()
    beginDraftSession('me')
    expect(getDraft('me', 'c:c1')).toBeNull()
  })

  it('starts a new week when the account signed in again before the session ran out once more', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const auth = await unauthorized('expired')
    vi.setSystemTime(Date.now() + 6 * 24 * 60 * 60 * 1000)
    auth.user = userFixture({ id: 'me' })
    beginDraftSession('me')
    await auth.checkAuth()
    await openedAgainAfter(6)
    beginDraftSession('me')
    expect(getDraft('me', 'c:c1')?.text).toBe('unsent')
  })

  it('drops them, and the unsent messages, from disk when another account signs in', async () => {
    await unauthorized('expired')
    beginDraftSession('someone-else')
    expect(localStorage.getItem(`${DRAFT_KEY_PREFIX}me`)).toBeNull()
    expect(Object.keys(localStorage).filter(key => key.includes('me.') || key.endsWith('.me'))).toEqual([])
    expect(localStorage.getItem('mnema.outbox.me.nonce1')).toBeNull()
    beginDraftSession('me')
    expect(getDraft('me', 'c:c1')).toBeNull()
  })

  it('drops them, but not the messages waiting to be sent, when the server did not say the session ran out (no header, as after a sign-out, or one a proxy dropped)', async () => {
    await unauthorized(null)
    expect(localStorage.getItem(`${DRAFT_KEY_PREFIX}me`)).toBeNull()
    expect(localStorage.getItem('mnema.outbox.me.nonce1')).not.toBeNull()
    beginDraftSession('someone-else')
    expect(localStorage.getItem('mnema.outbox.me.nonce1')).toBeNull()
  })

  it('keeps them when two parts of the app asked for the same page and share the answer', async () => {
    const auth = await unauthorized('expired')
    auth.user = userFixture({ id: 'me' })
    beginDraftSession('me')
    await Promise.allSettled([api('/api/messages/m1/thread', { dedupe: true }), api('/api/messages/m1/thread', { dedupe: true })])
    expect(auth.user).toBeNull()
    beginDraftSession('me')
    expect(getDraft('me', 'c:c1')?.text).toBe('unsent')
  })

  it('drops them for a header value it does not know', async () => {
    await unauthorized('revoked')
    expect(localStorage.getItem(`${DRAFT_KEY_PREFIX}me`)).toBeNull()
  })

  it('still drops them on an explicit sign-out after the session ran out', async () => {
    const auth = await unauthorized('expired')
    stubFetch(userFixture({ id: 'me' }))
    await auth.logout()
    expect(localStorage.getItem(`${DRAFT_KEY_PREFIX}me`)).toBeNull()
  })
})
