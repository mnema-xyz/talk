import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createGuestApi, GuestApiError, translateGuestError } from './guestApi'
import { setGuestLocale } from './guestI18n'

const MSG = {
  id: '11111111-1111-1111-1111-111111111111',
  author: { id: '22222222-2222-2222-2222-222222222222', name: 'Max', is_guest: true, is_bot: false },
  text: 'Hello',
  created_at: '2026-12-25T10:00:00Z',
  is_edited: false,
  files: [],
  reactions: [],
  for_you: false
}

const ME = {
  id: '22222222-2222-2222-2222-222222222222',
  name: 'Max',
  membership: 'none' as const,
  place: { scope: 'talk' as const, name: 'Game night' },
  channel_id: '33333333-3333-3333-3333-333333333333',
  can_write: true,
  can_react: true,
  can_speak: true,
  entered_at: '2026-12-25T10:00:00Z',
  ends_at: '2026-12-25T22:00:00Z'
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

beforeEach(() => { setGuestLocale('en') })

describe('guestApi', () => {
  it('reads health (200 and 503) and returns null on failure', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResp({ status: 'ok', version: '3.4.0', web_client_api: 2, community_name: 'Lantern Fox', features: ['guests'] }))
      .mockResolvedValueOnce(jsonResp({ status: 'unavailable', version: '3.4.0', web_client_api: 2, community_name: 'Lantern Fox', unavailable: ['storage'], error: { code: 'UNAVAILABLE', message: 'down' } }, 503))
      .mockRejectedValueOnce(new Error('offline'))
    const api = createGuestApi(fetchFn)

    expect(await api.fetchHealth()).toEqual({ communityName: 'Lantern Fox', communityIcon: '', guestsOpen: true })
    expect(await api.fetchHealth()).toEqual({ communityName: 'Lantern Fox', communityIcon: '', guestsOpen: false })
    expect(await api.fetchHealth()).toBeNull()
  })

  it('sends the link code only in the POST /api/guest/check body, never in URLs or errors', async () => {
    const secretCode = 'x7Kp2mQa'
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResp({ challenge: 'c1', tasks: 16, bits: 13 }))
      .mockResolvedValueOnce(jsonResp({ valid: false }))
    const api = createGuestApi(fetchFn)

    const ch = await api.createChallenge()
    expect(ch.challenge).toBe('c1')
    const ans = await api.checkLink(secretCode, 'c1', [1])
    expect(ans.valid).toBe(false)

    for (const [url] of fetchFn.mock.calls) {
      expect(String(url)).not.toContain(secretCode)
    }
    const [, checkInit] = fetchFn.mock.calls[1]!
    expect(JSON.parse(String(checkInit.body))).toEqual({ code: secretCode, challenge: 'c1', solution: [1] })
  })

  it('handles getMe (200, 401, 404), enter, leave and message CRUD', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResp(ME))
      .mockResolvedValueOnce(jsonResp({ error: { code: 'UNAUTHORIZED', message: 'no visit' } }, 401))
      .mockResolvedValueOnce(jsonResp(ME, 201))
      .mockResolvedValueOnce(jsonResp([MSG]))
      .mockResolvedValueOnce(jsonResp(MSG, 201))
      .mockResolvedValueOnce(jsonResp({ ...MSG, text: 'Edited', is_edited: true }))
      .mockResolvedValueOnce(jsonResp(null, 204))
      .mockResolvedValueOnce(jsonResp({ message_id: MSG.id, reactions: [{ emoji: '👍', count: 1, mine: true }] }))
      .mockResolvedValueOnce(jsonResp(null, 204))
    const api = createGuestApi(fetchFn)

    expect((await api.getMe())?.name).toBe('Max')
    expect(await api.getMe()).toBeNull()
    expect(await api.enter('t1', 'Max', 2)).toMatchObject({ id: ME.id })
    expect(await api.listMessages({ before: MSG.id, limit: 25 })).toHaveLength(1)
    expect((await api.postMessage('Hello', { replyToId: MSG.id, nonce: MSG.id })).id).toBe(MSG.id)
    expect((await api.editMessage(MSG.id, 'Edited')).is_edited).toBe(true)
    await api.deleteMessage(MSG.id)
    expect((await api.toggleReaction(MSG.id, '👍')).reactions[0]?.mine).toBe(true)
    await api.leave()
  })

  it('takes the answers to a question at the door as answers, the 409 included, and everything else as an error', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResp({ wait: 'w1', state: 'waiting' }, 202))
      .mockResolvedValueOnce(jsonResp({ state: 'waiting' }, 202))
      .mockResolvedValueOnce(jsonResp({ state: 'no_answer' }, 409))
      .mockResolvedValueOnce(jsonResp(ME, 201))
      .mockResolvedValueOnce(jsonResp({ state: 'maybe' }, 409))
      .mockResolvedValueOnce(jsonResp({ error: { code: 'RATE_LIMITED', message: 'too many requests: retry in 5 s' } }, 429))
    const api = createGuestApi(fetchFn)
    expect(await api.enter('t1', 'Max', 2)).toEqual({ wait: 'w1', state: 'waiting' })
    expect(await api.askAgain('w1')).toEqual({ state: 'waiting' })
    expect(await api.askAgain('w1')).toEqual({ state: 'no_answer' })
    expect(await api.askAgain('w1')).toMatchObject({ id: ME.id })
    await expect(api.askAgain('w1')).rejects.toThrow('guest.WaitAnswer')
    await expect(api.askAgain('w1')).rejects.toMatchObject({ status: 429 })
    expect(JSON.parse(String(fetchFn.mock.calls[1]![1].body))).toEqual({ wait: 'w1' })
  })

  it('says in plain words why a guest did not become a member', async () => {
    const cases = [
      [409, 'username is already taken', 'already taken'],
      [400, 'this username is reserved', 'reserved'],
      [400, "username must be 2-32 characters: lowercase letters, digits, '_' and '.'", 'lowercase letters'],
      [400, 'password must be at least 10 characters', 'at least 10'],
      [400, 'password must be at most 72 bytes', 'too long'],
      [403, 'nobody allows you to become a member right now', 'nobody lets you'],
      [409, 'guest links are paused for now: try again later', 'paused'],
      [503, 'sign-ups are paused for now: try again later', 'paused'],
      [500, 'boom', 'didn’t work']
    ] as const
    for (const [status, message, words] of cases) {
      const api = createGuestApi(vi.fn().mockResolvedValue(jsonResp({ error: { code: 'X', message } }, status)))
      await expect(api.signUp('max', 'secret-secret')).rejects.toMatchObject({ status, message: expect.stringContaining(words) as string })
    }
    const fetchFn = vi.fn().mockResolvedValueOnce(jsonResp({ user: {} }, 201)).mockResolvedValueOnce(jsonResp(null, 204))
    const api = createGuestApi(fetchFn)
    await expect(api.signUp('max', 'secret-secret')).resolves.toBeUndefined()
    await expect(api.askMembership()).resolves.toBeUndefined()
    expect(fetchFn.mock.calls.map(call => call[0] as string)).toEqual(['/api/guest/signup', '/api/guest/membership'])
  })

  it('translates server errors cleanly and preserves AbortError', async () => {
    expect(translateGuestError(409, 'CONFLICT', 'the rules have changed: read them again')).toContain('rules have changed')
    expect(translateGuestError(409, 'CONFLICT', '3 guests from this network are here already')).toContain('network')
    expect(translateGuestError(429, 'RATE_LIMITED', 'slow mode: wait 7 s before sending')).toContain('7 s')
    expect(translateGuestError(429, 'RATE_LIMITED', 'too many requests: retry in 5 s')).toContain('5 s')
    expect(translateGuestError(429, 'RATE_LIMITED', 'limit')).toContain('Too many requests')
    expect(translateGuestError(400, 'INVALID_INPUT', 'name too long')).toContain('name')
    expect(translateGuestError(500, 'INTERNAL_ERROR', '')).toContain('Something went wrong')

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' })
    const fetchFn = vi.fn()
      .mockRejectedValueOnce(abortErr)
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(jsonResp({ error: { code: 'FORBIDDEN', message: 'this post is locked' } }, 403))
    const api = createGuestApi(fetchFn)

    await expect(api.createChallenge()).rejects.toMatchObject({ name: 'AbortError' })
    await expect(api.createChallenge()).rejects.toBeInstanceOf(GuestApiError)
    await expect(api.postMessage('hi')).rejects.toMatchObject({ status: 403, rawMessage: 'this post is locked' })

    const edgeFetch = vi.fn()
      .mockResolvedValueOnce(jsonResp({ error: { code: 'INTERNAL_ERROR', message: 'boom' } }, 500))
      .mockResolvedValueOnce(jsonResp({ not: 'an-array' }))
      .mockResolvedValueOnce(jsonResp([]))
    const edgeApi = createGuestApi(edgeFetch)
    await expect(edgeApi.getMe()).rejects.toBeInstanceOf(GuestApiError)
    await expect(edgeApi.listMessages()).rejects.toThrow('expected array')
    expect(await edgeApi.listMessages()).toEqual([])
  })
})
