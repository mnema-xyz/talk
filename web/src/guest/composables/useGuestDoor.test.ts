import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ASK_EVERY_MS, ASK_LOST_MS, useGuestDoor } from './useGuestDoor'
import { keepVisitInTab } from '../lib/guestTab'
import { LAST_JOIN_KEY, STORAGE_KEY } from '../../talk/lib/voiceSession'
import { GuestApiError, type GuestApi } from '../lib/guestApi'
import { setGuestLocale } from '../lib/guestI18n'
import type { GuestCheckAnswer, GuestMe } from '../../types/rest'

const ME: GuestMe = {
  id: '22222222-2222-2222-2222-222222222222',
  name: 'Max',
  membership: 'none',
  place: { scope: 'talk', name: 'Game night' },
  channel_id: '33333333-3333-3333-3333-333333333333',
  can_write: true,
  can_react: true,
  can_speak: true,
  entered_at: '2026-12-25T10:00:00Z',
  ends_at: '2026-12-25T22:00:00Z'
}

const OPEN_CHECK: GuestCheckAnswer = {
  valid: true,
  state: 'open',
  people: 3,
  place: { scope: 'talk', name: 'Game night' },
  rules: { version: 2, text: '1. Be kind.' },
  ticket: 'ticket-1'
}

function makeApi(overrides: Partial<GuestApi> = {}): GuestApi {
  return {
    fetchHealth: vi.fn().mockResolvedValue({ communityName: 'Lantern Fox', communityIcon: '', guestsOpen: true }),
    getMe: vi.fn().mockResolvedValue(null),
    createChallenge: vi.fn().mockResolvedValue({ challenge: 'c1', tasks: 2, bits: 4 }),
    checkLink: vi.fn().mockResolvedValue(OPEN_CHECK),
    enter: vi.fn().mockResolvedValue(ME),
    askAgain: vi.fn(),
    askMembership: vi.fn().mockResolvedValue(undefined),
    signUp: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn().mockResolvedValue(undefined),
    listMessages: vi.fn().mockResolvedValue([]),
    postMessage: vi.fn(),
    editMessage: vi.fn(),
    deleteMessage: vi.fn(),
    toggleReaction: vi.fn(),
    ...overrides
  }
}

beforeEach(() => {
  setGuestLocale('en')
  sessionStorage.clear()
  localStorage.clear()
})

describe('useGuestDoor', () => {
  it('resumes an active visit immediately on reload without running PoW', async () => {
    keepVisitInTab(ME.id)
    const api = makeApi({ getMe: vi.fn().mockResolvedValue(ME) })
    const solve = vi.fn()
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve })
    await door.start()
    expect(door.phase.value).toBe('inside')
    expect(door.me.value?.id).toBe(ME.id)
    expect(solve).not.toHaveBeenCalled()
  })

  it('asks in a tab that was not on the visit, goes on when told to, and then reloads without asking', async () => {
    const api = makeApi({ getMe: vi.fn().mockResolvedValue(ME) })
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve: vi.fn() })
    await door.start()
    expect(door.phase.value).toBe('resume')
    expect(door.me.value?.name).toBe('Max')
    await door.continueVisit()
    expect(door.phase.value).toBe('inside')

    const reloaded = useGuestDoor({ code: 'x7Kp2mQa', api, solve: vi.fn() })
    await reloaded.start()
    expect(reloaded.phase.value).toBe('inside')
  })

  it('asks a tab that was on another visit', async () => {
    keepVisitInTab('an earlier one')
    const door = useGuestDoor({ code: 'x7Kp2mQa', api: makeApi({ getMe: vi.fn().mockResolvedValue(ME) }), solve: vi.fn() })
    await door.start()
    expect(door.phase.value).toBe('resume')
  })

  it('takes a visit that a person came in with as its tab\'s own', async () => {
    const api = makeApi()
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve: vi.fn().mockResolvedValue([1, 2]) })
    await door.start()
    door.name.value = 'Max'
    door.accepted.value = true
    await door.submitEnter()
    vi.mocked(api.getMe).mockResolvedValue(ME)
    await door.start()
    expect(door.phase.value).toBe('inside')
  })

  it('ends the old visit on the server before it starts anew, and keeps nothing of it', async () => {
    let ended!: () => void
    const getMe = vi.fn().mockResolvedValueOnce(ME).mockResolvedValue(null)
    const api = makeApi({ getMe, leave: vi.fn(() => new Promise<void>(resolve => { ended = resolve })) })
    sessionStorage.setItem(STORAGE_KEY, '{}')
    localStorage.setItem(LAST_JOIN_KEY, 'join')
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve: vi.fn().mockResolvedValue([1, 2]) })
    await door.start()
    const anew = door.startNew()
    expect(door.phase.value).toBe('resume')
    ended()
    await anew
    expect(door.phase.value).toBe('door')
    expect(door.me.value).toBeNull()
    expect(door.name.value).toBe('')
    expect([sessionStorage.length, localStorage.length]).toEqual([0, 0])
  })

  it('stays at the question and says why when the old visit cannot be ended', async () => {
    const api = makeApi({ getMe: vi.fn().mockResolvedValue(ME), leave: vi.fn().mockRejectedValue(new GuestApiError(0, 'NETWORK', '', 'No connection.')) })
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve: vi.fn() })
    await door.start()
    await door.startNew()
    expect(door.phase.value).toBe('resume')
    expect(door.doorError.value).toBe('No connection.')
    expect(door.entering.value).toBe(false)
  })

  it('opens the door when the old visit is over by the time of the answer', async () => {
    for (const act of ['continueVisit', 'startNew'] as const) {
      const getMe = vi.fn().mockResolvedValueOnce(ME).mockResolvedValue(null)
      const api = makeApi({ getMe, leave: vi.fn().mockRejectedValue(new GuestApiError(401, 'UNAUTHORIZED', '', 'No visit.')) })
      const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve: vi.fn().mockResolvedValue([1, 2]) })
      await door.start()
      await door[act]()
      expect(door.phase.value).toBe('door')
    }
  })

  it('leaves no memory of the visit in the tab after Leave', async () => {
    const door = useGuestDoor({ code: 'x7Kp2mQa', api: makeApi(), solve: vi.fn().mockResolvedValue([1, 2]) })
    await door.start()
    door.name.value = 'Max'
    door.accepted.value = true
    await door.submitEnter()
    await door.leaveVisit()
    expect([sessionStorage.length, localStorage.length]).toEqual([0, 0])
  })

  it('takes one press of either way at a time', async () => {
    const api = makeApi({ getMe: vi.fn().mockResolvedValue(ME), leave: vi.fn(() => new Promise<void>(() => {})) })
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve: vi.fn() })
    await door.start()
    void door.startNew()
    void door.startNew()
    void door.continueVisit()
    expect(api.leave).toHaveBeenCalledTimes(1)
    expect(api.getMe).toHaveBeenCalledTimes(1)
  })

  it.each([
    [new GuestApiError(429, 'RATE_LIMITED', '', 'Too many requests.'), 'Too many requests.'],
    [new Error('offline'), 'Couldn’t reach the server. Check your connection and try again.']
  ])('stays at the question when going on fails: %o', async (failure, said) => {
    const api = makeApi({ getMe: vi.fn().mockResolvedValueOnce(ME).mockRejectedValue(failure) })
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve: vi.fn() })
    await door.start()
    await door.continueVisit()
    expect([door.phase.value, door.doorError.value, door.entering.value]).toEqual(['resume', said, false])
  })

  it.each(['answers', 'fails'])('does nothing with an answer that comes after the page let go and %s', async way => {
    let settle!: () => void
    const late = new Promise<GuestMe>((resolve, reject) => {
      settle = () => { if (way === 'answers') resolve(ME); else reject(Object.assign(new Error('gone'), { name: 'AbortError' })) }
    })
    const api = makeApi({ getMe: vi.fn().mockResolvedValueOnce(ME).mockReturnValue(late) })
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve: vi.fn() })
    await door.start()
    const going = door.continueVisit()
    door.dispose()
    settle()
    await going
    expect([door.phase.value, door.doorError.value]).toEqual(['resume', ''])
  })

  it('shows neutral EndLink when code is empty, guests are switched off (404), or link is invalid', async () => {
    const empty = useGuestDoor({ code: '', api: makeApi() })
    await empty.start()
    expect(empty.phase.value).toBe('ended')
    expect(empty.endKind.value).toBe('link')

    const switchedOff = useGuestDoor({
      code: 'x7Kp2mQa',
      api: makeApi({ createChallenge: vi.fn().mockRejectedValue(new GuestApiError(404, 'NOT_FOUND', 'route not found', 'Not found')) }),
      solve: vi.fn()
    })
    await switchedOff.start()
    expect(switchedOff.phase.value).toBe('ended')
    expect(switchedOff.endKind.value).toBe('link')

    const invalid = useGuestDoor({
      code: 'x7Kp2mQa',
      api: makeApi({ checkLink: vi.fn().mockResolvedValue({ valid: false }) }),
      solve: vi.fn().mockResolvedValue([1, 2])
    })
    await invalid.start()
    expect(invalid.endKind.value).toBe('link')
  })

  it('lets the user type and submit while the background challenge is still running', async () => {
    let finishSolve!: (sol: number[]) => void
    const solve = vi.fn(() => new Promise<number[]>(res => { finishSolve = res }))
    const api = makeApi()
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve })

    const booting = door.start()
    await Promise.resolve()
    await Promise.resolve()
    expect(door.phase.value).toBe('door')
    expect(door.checkStatus.value).toBe('checking')

    door.name.value = 'Max'
    door.accepted.value = true
    await door.submitEnter()
    expect(door.entering.value).toBe(true)

    finishSolve([1, 2])
    await booting
    expect(door.phase.value).toBe('inside')
    expect(api.enter).toHaveBeenCalledWith('ticket-1', 'Max', 2, expect.any(AbortSignal))
  })

  it('validates missing name and acceptance, handles rule changes and retries stale tickets without losing input', async () => {
    let clock = 1_000_000
    const enter = vi.fn()
      .mockRejectedValueOnce(new GuestApiError(409, 'CONFLICT', 'the rules have changed: read them again', 'Rules changed'))
      .mockRejectedValueOnce(new GuestApiError(400, 'INVALID_INPUT', 'the ticket is used or too old: check the link again', 'Ticket old'))
      .mockResolvedValueOnce(ME)
    const api = makeApi({ enter })
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve: vi.fn().mockResolvedValue([1, 2]), now: () => clock })
    await door.start()

    await door.submitEnter()
    expect(door.doorError.value).toContain('name')

    door.name.value = 'Max'
    await door.submitEnter()
    expect(door.doorError.value).toContain('rules')

    door.accepted.value = true
    await door.submitEnter()
    expect(door.name.value).toBe('Max')
    expect(door.accepted.value).toBe(false)
    expect(door.doorError.value).toBe('Rules changed')

    door.accepted.value = true
    clock += 5 * 60 * 1000
    await door.submitEnter()
    expect(door.phase.value).toBe('inside')
    expect(enter).toHaveBeenCalledTimes(3)
  })

  describe('a link that asks', () => {
    const askDoor = (askAgain: GuestApi['askAgain'], now?: () => number) => {
      const door = useGuestDoor({
        code: 'x7Kp2mQa',
        api: makeApi({
          checkLink: vi.fn().mockResolvedValue({ valid: true, ask: true, ticket: 't1' }),
          enter: vi.fn().mockResolvedValue({ wait: 'w1', state: 'waiting' }),
          askAgain
        }),
        solve: vi.fn().mockResolvedValue([1]),
        ...(now ? { now } : {})
      })
      return door
    }
    async function knock(door: ReturnType<typeof askDoor>) {
      await door.start()
      door.name.value = 'Max'
      door.accepted.value = true
      void door.submitEnter()
      await vi.advanceTimersByTimeAsync(0)
      expect(door.phase.value).toBe('waiting')
    }
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('waits until somebody says yes, over a refused question too', async () => {
      const askAgain = vi.fn()
        .mockResolvedValueOnce({ state: 'waiting' })
        .mockRejectedValueOnce(new GuestApiError(429, 'RATE_LIMITED', '', ''))
        .mockResolvedValueOnce(ME)
      const door = askDoor(askAgain)
      await knock(door)
      await vi.advanceTimersByTimeAsync(2 * ASK_EVERY_MS)
      expect(door.phase.value).toBe('waiting')
      await vi.advanceTimersByTimeAsync(ASK_EVERY_MS)
      expect(door.phase.value).toBe('inside')
      expect(door.me.value?.id).toBe(ME.id)
      await vi.advanceTimersByTimeAsync(5 * ASK_EVERY_MS)
      expect(askAgain).toHaveBeenCalledTimes(3)
    })

    it.each([['no_answer', 'no_answer'], ['closed', 'link_closed'], ['full', 'full']] as const)('ends after %s', async (state, kind) => {
      const door = askDoor(vi.fn().mockResolvedValue({ state }))
      await knock(door)
      await vi.advanceTimersByTimeAsync(ASK_EVERY_MS)
      expect(door.endKind.value).toBe(kind)
    })

    it('gives up when the server is not heard of any more, and asks no longer once cancelled', async () => {
      const silent = vi.fn(() => new Promise<never>(() => {}))
      const door = askDoor(silent, () => Date.now())
      await knock(door)
      await vi.advanceTimersByTimeAsync(ASK_LOST_MS + 15_000)
      expect(door.endKind.value).toBe('no_answer')

      const askAgain = vi.fn().mockResolvedValue({ state: 'waiting' })
      const left = askDoor(askAgain)
      await knock(left)
      await left.start()
      await vi.advanceTimersByTimeAsync(5 * ASK_EVERY_MS)
      expect(askAgain).not.toHaveBeenCalled()
      expect(left.phase.value).toBe('door')
      expect(left.name.value).toBe('Max')
    })
  })

  it('handles full links, leave and live right updates', async () => {
    const fullDoor = useGuestDoor({
      code: 'x7Kp2mQa',
      api: makeApi({ enter: vi.fn().mockRejectedValue(new GuestApiError(409, 'CONFLICT', 'it is full right now', 'Full')) }),
      solve: vi.fn().mockResolvedValue([1])
    })
    await fullDoor.start()
    fullDoor.name.value = 'Max'
    fullDoor.accepted.value = true
    await fullDoor.submitEnter()
    expect(fullDoor.endKind.value).toBe('full')

    const activeDoor = useGuestDoor({ code: 'x7Kp2mQa', api: makeApi({ getMe: vi.fn().mockResolvedValue(ME) }) })
    await activeDoor.start()
    activeDoor.updateRights({ can_write: false, can_react: false, can_speak: false })
    expect(activeDoor.me.value?.can_write).toBe(false)
    await activeDoor.leaveVisit()
    expect(activeDoor.endKind.value).toBe('left')
    activeDoor.dispose()
  })

  it('recovers from failed initial checks, handles enter errors, and maps empty Talks cleanly', async () => {
    const failCheckDoor = useGuestDoor({
      code: 'x7Kp2mQa',
      api: makeApi({
        createChallenge: vi.fn()
          .mockRejectedValueOnce(new Error('offline'))
          .mockResolvedValueOnce({ challenge: 'c2', tasks: 1, bits: 2 }),
        checkLink: vi.fn().mockResolvedValue({ valid: true, state: 'open', place: { scope: 'chat', name: 'gen' }, ticket: 't2' })
      }),
      solve: vi.fn().mockResolvedValue([1])
    })
    await failCheckDoor.start()
    expect(failCheckDoor.checkStatus.value).toBe('failed')
    failCheckDoor.name.value = 'Max'
    await failCheckDoor.submitEnter()
    expect(failCheckDoor.doorError.value).toContain('privacy')
    failCheckDoor.accepted.value = true
    await failCheckDoor.submitEnter()
    expect(failCheckDoor.phase.value).toBe('inside')
    failCheckDoor.dispose()

    const enterErrDoor = useGuestDoor({
      code: 'x7Kp2mQa',
      api: makeApi({
        getMe: vi.fn().mockRejectedValue(new Error('net')),
        enter: vi.fn()
          .mockRejectedValueOnce(new Error('dropped'))
          .mockRejectedValueOnce(new GuestApiError(400, 'INVALID_INPUT', 'bad name', 'Bad name'))
      }),
      solve: vi.fn().mockResolvedValue([1])
    })
    await enterErrDoor.start()
    enterErrDoor.name.value = 'Max'
    enterErrDoor.accepted.value = true
    await enterErrDoor.submitEnter()
    expect(enterErrDoor.doorError.value).toContain('server')
    await enterErrDoor.submitEnter()
    expect(enterErrDoor.doorError.value).toBe('Bad name')
    enterErrDoor.dispose()

    const emptyCheckDoor = useGuestDoor({
      code: 'x7Kp2mQa',
      api: makeApi({
        fetchHealth: vi.fn().mockResolvedValue({ communityName: 'Lantern', communityIcon: 'v2', guestsOpen: true }),
        checkLink: vi.fn().mockResolvedValue({ valid: true, state: 'empty', place: { scope: 'talk', name: 'Lounge' }, people: 0 }),
        leave: vi.fn().mockRejectedValue(new Error('offline'))
      }),
      solve: vi.fn().mockResolvedValue([1])
    })
    await emptyCheckDoor.start()
    expect(emptyCheckDoor.communityIcon.value).toBe('v2')
    expect(emptyCheckDoor.endKind.value).toBe('empty')
    await emptyCheckDoor.leaveVisit()
    expect(emptyCheckDoor.endKind.value).toBe('left')
    emptyCheckDoor.dispose()
  })
})
