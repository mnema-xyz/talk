import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CallListener } from './api'
import { GroupLine, type LineStep } from './groupLine'
import { anna, ben, channel, said, Talk } from './groupTalk.fixture'
import type { FrameStats } from './frame'
import type { MediaGuard } from './guard'
import { APART_NOTICE_MS, lineMediaCall, ROOM_WAIT_MS } from './lineCall'
import type { PageMessage } from './lineMessages'
import { LEASE_MS, PERMIT_EVERY_MS } from './sendPermit'
import { MAINTENANCE_MS } from './bounds'

/** Keeps what the call does to the frames. */
function recordingGuard() {
  let stats: (senders: Record<string, FrameStats>) => void = () => {}
  const guard = {
    armSender: vi.fn(() => true), armReceiver: vi.fn(() => true), setKey: vi.fn(), dropKeys: vi.fn(), maySend: vi.fn(), reset: vi.fn(),
    carried: vi.fn((_line: RTCRtpSender | RTCRtpReceiver) => true),
    onStats: (listener: typeof stats) => { stats = listener },
  } satisfies MediaGuard
  return Object.assign(guard, { hears: (senders: Record<string, FrameStats>) => stats(senders) })
}

function recordingListener() {
  const sent: PageMessage[] = []
  return { sent, key: vi.fn(), send: vi.fn((_channel: string, message: PageMessage) => { sent.push(message) }), reconnect: vi.fn(), unanswered: vi.fn(), paused: vi.fn(), verification: vi.fn() } satisfies CallListener & { sent: PageMessage[] }
}

/** Real cryptography does not run on fake timers: turns of the event loop until `done`. */
async function until(done: () => boolean) {
  const { setImmediate: turn } = await vi.importActual<typeof import('node:timers')>('node:timers')
  // By the real clock (performance is not faked): a slow machine needs more turns, not another result.
  for (const end = performance.now() + 4000; !done() && performance.now() < end;) await new Promise<void>(resolve => { turn(() => resolve()) })
  expect(done()).toBe(true)
}

/** Ben's call. Anna is the other member, and the test is the server. */
async function ring() {
  const guard = recordingGuard(), told = recordingListener()
  const talk = await Talk.open()
  const call = lineMediaCall(guard)
  call.listen(told)
  call.start(channel, ben)
  const says = (type: string, body: unknown) => { call.receive(type, ++talk.n, body) }
  vi.spyOn(talk, 'says').mockImplementation(async (type, body) => { says(type, body); return {} as LineStep })
  /** Ben enters and Anna lets him in. */
  async function comes() {
    talk.n = 0
    const enter = await call.enter()
    if (!enter) throw new Error('expected a package')
    talk.seats = [{ user_id: anna, status: 'here' }, { user_id: ben, status: 'here', package: enter.package }]
    await talk.room()
    await talk.commits({ adds: [{ id: ben, package: enter.package }] })
    await until(() => told.sent.some(({ type }) => type === 'media_proof'))
  }
  return { call, guard, told, talk, comes }
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }) })
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const lastPermit = (guard: ReturnType<typeof recordingGuard>) => (guard.maySend.mock.lastCall as unknown as [number])[0]

describe('a call that follows the media group', () => {
  it('seals nothing before it is let in, then with the keys of the group', async () => {
    const { guard, told, comes } = await ring()
    await vi.advanceTimersByTimeAsync(PERMIT_EVERY_MS)
    expect(lastPermit(guard)).toBe(0)
    await comes()
    expect(guard.setKey).toHaveBeenCalledOnce()
    expect(guard.setKey).toHaveBeenCalledWith(expect.any(Number), expect.objectContaining({ verifiers: expect.any(Map) }), true, false)
    expect(told.key).toHaveBeenCalledOnce()
    expect(told.verification).toHaveBeenCalledWith(expect.objectContaining({ members: [anna, ben] }))
    expect(lastPermit(guard)).toBe(LEASE_MS)
    expect(told.paused).toHaveBeenLastCalledWith(null)
  })

  it('stops by itself when the server answers nothing any more, and goes on with the first answer', async () => {
    const { call, guard, told, comes } = await ring()
    await comes()
    await vi.advanceTimersByTimeAsync(20_000 + PERMIT_EVERY_MS)
    expect(lastPermit(guard)).toBe(0)
    await vi.advanceTimersByTimeAsync(APART_NOTICE_MS)
    expect(told.paused).toHaveBeenLastCalledWith('apart')
    call.answered(Date.now())
    expect(lastPermit(guard)).toBe(LEASE_MS)
    expect(told.paused).toHaveBeenLastCalledWith(null)
  })

  it('says nothing of the few seconds without keys that a drop can cost', async () => {
    const { told } = await ring()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(told.paused).not.toHaveBeenCalled()
  })

  it('gives the keys up at once when the group is given up, and asks to be let into the next', async () => {
    const { guard, told, talk, comes } = await ring()
    await comes()
    told.sent.length = 0
    talk.leader = null
    talk.number = 0
    await talk.says('media_lead', { number: 0, lead: null })
    await until(() => told.sent.length > 0)
    expect(guard.dropKeys).toHaveBeenCalledOnce()
    expect(lastPermit(guard)).toBe(0)
    expect(told.verification).toHaveBeenLastCalledWith(null)
    expect(said({ out: told.sent } as LineStep)).toContain('media_offer')
  })

  it('connects again after a gap in the numbers', async () => {
    const { call, told, comes, talk } = await ring()
    await comes()
    call.receive('media_lead', talk.n + 2, { number: talk.number, lead: anna })
    await until(() => told.reconnect.mock.calls.length > 0)
    expect(told.reconnect).toHaveBeenCalledOnce()
  })

  it('does what had to wait when its time comes, and what is due every half minute', async () => {
    const act = vi.spyOn(GroupLine.prototype, 'act').mockResolvedValue({ out: [], wakeAt: null })
    const tick = vi.spyOn(GroupLine.prototype, 'tick').mockResolvedValue({ out: [], wakeAt: Date.now() + MAINTENANCE_MS + 700 })
    await ring()
    await vi.advanceTimersByTimeAsync(MAINTENANCE_MS)
    expect(tick).toHaveBeenCalledOnce()
    expect(act).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(700)
    expect(act).toHaveBeenCalledOnce()
  })
})

describe('a server that knows nothing of the media group', () => {
  /** Ben has sent his voice_join, and the server answers a ping he sent `later` than that. */
  async function pongWithoutRoom(call: Awaited<ReturnType<typeof ring>>['call'], later = 1) {
    await call.enter()
    const sentAt = Date.now() + later
    await vi.advanceTimersByTimeAsync(5000)
    call.answered(sentAt)
  }

  it('is noticed when it answers pings and never tells the room', async () => {
    const { call, told } = await ring()
    await pongWithoutRoom(call)
    expect(told.unanswered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(ROOM_WAIT_MS)
    expect(told.unanswered).toHaveBeenCalledOnce()
  })

  it('is noticed with its first answer when the page slept before that', async () => {
    const { call, told } = await ring()
    await call.enter()
    await vi.advanceTimersByTimeAsync(ROOM_WAIT_MS)
    expect(told.unanswered).not.toHaveBeenCalled()
    call.answered(Date.now())
    call.answered(Date.now())
    expect(told.unanswered).toHaveBeenCalledOnce()
  })

  it.each([
    ['tells the room', async ({ talk }: Awaited<ReturnType<typeof ring>>) => { await talk.room() }],
    ['is gone meanwhile', async ({ call }: Awaited<ReturnType<typeof ring>>) => { call.lost() }],
    ['is left', async ({ call }: Awaited<ReturnType<typeof ring>>) => { call.stop() }],
  ])('is not meant when the server %s', async (_what, happens) => {
    const world = await ring()
    await pongWithoutRoom(world.call)
    await happens(world)
    await vi.advanceTimersByTimeAsync(ROOM_WAIT_MS)
    expect(world.told.unanswered).not.toHaveBeenCalled()
  })

  it('is not meant when the page was frozen or the computer slept, and the room still waits to be read', async () => {
    const { call, told, talk } = await ring()
    await call.enter()
    // On waking the timer runs first.
    await vi.advanceTimersByTimeAsync(ROOM_WAIT_MS)
    await talk.room()
    call.answered(Date.now())
    expect(told.unanswered).not.toHaveBeenCalled()
  })

  it('is not meant when the line died just after the voice_join, and only a ping from before was answered', async () => {
    const { call, told } = await ring()
    await pongWithoutRoom(call, 0)
    await vi.advanceTimersByTimeAsync(ROOM_WAIT_MS)
    expect(told.unanswered).not.toHaveBeenCalled()
    // The next connection waits anew, also for the older server that may answer there.
    call.lost()
    await pongWithoutRoom(call)
    await vi.advanceTimersByTimeAsync(ROOM_WAIT_MS)
    expect(told.unanswered).toHaveBeenCalledOnce()
  })
})

describe('a connection that is gone', () => {
  it('has nothing to say any more, and the call goes on with its keys', async () => {
    const { call, guard, told, talk, comes } = await ring()
    await comes()
    const act = vi.spyOn(GroupLine.prototype, 'act')
    call.lost()
    await talk.says('media_lead', { number: 0, lead: null })
    await call.enter()
    expect(guard.dropKeys).not.toHaveBeenCalled()
    expect(told.reconnect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(lastPermit(guard)).toBe(LEASE_MS)
    expect(act).not.toHaveBeenCalled()
  })
})

describe('the end of a call', () => {
  it('forgets the secrets of the group, also when it ends in the middle of a step', async () => {
    const { call, guard, told, talk, comes } = await ring()
    await comes()
    const close = vi.spyOn(GroupLine.prototype, 'close')
    told.sent.length = 0
    await talk.commits({})
    // The commit is being followed when the member leaves.
    await Promise.resolve()
    call.stop()
    await until(() => close.mock.results.length > 0)
    await close.mock.results[0]?.value
    expect(told.sent).toEqual([])
    expect(guard.setKey).toHaveBeenCalledOnce()
  })

  it('takes the keys from the frames, and what still comes in changes nothing', async () => {
    const { call, guard, told, talk, comes } = await ring()
    await comes()
    const { calls } = guard.setKey.mock
    call.stop()
    expect(guard.reset).toHaveBeenCalled()
    expect(told.verification).toHaveBeenLastCalledWith(null)
    const before = guard.maySend.mock.calls.length
    await talk.says('media_lead', { number: 1, lead: ben })
    call.answered(Date.now())
    call.lost()
    expect(await call.enter()).toBeNull()
    await vi.advanceTimersByTimeAsync(MAINTENANCE_MS)
    expect(calls).toHaveLength(1)
    expect(guard.maySend).toHaveBeenCalledTimes(before)
  })

  it('arms no line outside a Talk, nor for a publisher without a name', async () => {
    const guard = recordingGuard()
    const call = lineMediaCall(guard)
    const [sender, receiver] = [{} as RTCRtpSender, {} as RTCRtpReceiver]
    call.start('no channel', ben)
    expect([call.protectSender(sender, 0), call.prepareIncoming(receiver), call.protectIncoming(receiver, anna, 0)]).toEqual([false, false, false])
    call.start(channel, ben)
    expect([call.protectSender(sender, 2, 1, false), call.prepareIncoming(receiver), call.protectIncoming(receiver, anna, 0)]).toEqual([true, true, true])
    expect([call.protectIncoming(undefined, anna, 0), call.protectIncoming(receiver, 'nobody', 0)]).toEqual([false, false])
    expect(guard.armSender).toHaveBeenCalledWith(sender, channel, ben, 2, 1, false)
    expect(guard.armReceiver.mock.calls).toEqual([[receiver, channel, null], [receiver, channel, anna, 0]])
  })

  it('knows which line no frame has come through', () => {
    const guard = recordingGuard()
    const call = lineMediaCall(guard)
    const [sender, receiver] = [{} as RTCRtpSender, {} as RTCRtpReceiver]
    guard.carried.mockImplementation(line => line === sender)
    expect([call.carried?.(sender), call.carried?.(receiver)]).toEqual([true, false])
  })
})

describe('whom I cannot hear', () => {
  it('is told until the keys of another group are there', async () => {
    const { call, guard, comes } = await ring()
    guard.hears({ [anna]: { opened: 0, unreadable: 2 } })
    expect([...call.unreadableSince?.().keys() ?? []]).toEqual([anna])
    await comes()
    expect(call.unreadableSince?.().size).toBe(0)
  })
})
