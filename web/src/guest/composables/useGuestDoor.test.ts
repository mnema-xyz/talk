import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ASK_EVERY_MS, ASK_LOST_MS, useGuestDoor } from './useGuestDoor'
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

beforeEach(() => { setGuestLocale('en') })

describe('useGuestDoor', () => {
  it('resumes an active visit immediately on reload without running PoW', async () => {
    const api = makeApi({ getMe: vi.fn().mockResolvedValue(ME) })
    const solve = vi.fn()
    const door = useGuestDoor({ code: 'x7Kp2mQa', api, solve })
    await door.start()
    expect(door.phase.value).toBe('inside')
    expect(door.me.value?.id).toBe(ME.id)
    expect(solve).not.toHaveBeenCalled()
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
