import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installMediaCall } from '../../../lib/media/api'
import { clock, monotonicNow } from '../../../lib/media/clock'
import type { MediaStat } from '../../lib/mediaStats'
import { permissiveMediaCall } from '../useWebRTC.harness.fixture'
import { DEAD_AFTER_MS, RENEWALS_PER_CALL, RENEWAL_GAP_MS, watchDeadLines } from './deadLines'
import type { Cx } from './state'

// One member's connection as its statistics show it: my microphone on line 0, another member's voice on line 1.
const mine = { sender: { name: 'my microphone' }, receiver: {} }
const theirs = { sender: {}, receiver: { name: 'their voice' } }
const silent = new Set<unknown>()
let packets = 0
let payload = 120
let energy = 0
let now = 0
let conn: { connectionState: RTCPeerConnectionState, getTransceivers: () => unknown[] }
let renewed: number
let sent: unknown[]
let cx: Cx

const report = () => new Map(([
  { id: 'source', type: 'media-source', kind: 'audio', totalAudioEnergy: energy },
  { id: 'out', type: 'outbound-rtp', kind: 'audio', mid: '0', mediaSourceId: 'source', packetsSent: 0 },
  { id: 'in', type: 'inbound-rtp', kind: 'audio', mid: '1', packetsReceived: packets, bytesReceived: packets * payload },
  { id: 'camera', type: 'inbound-rtp', kind: 'video', mid: '2', packetsReceived: packets },
] satisfies MediaStat[]).map(stat => [stat.id, stat])) as unknown as RTCStatsReport

beforeEach(() => {
  silent.clear()
  packets = energy = renewed = 0
  payload = 120
  now = 1_000_000
  sent = []
  clock.now = () => now
  conn = { connectionState: 'connected', getTransceivers: () => [{ mid: '0', ...mine }, { mid: '1', ...theirs }] }
  installMediaCall({ ...permissiveMediaCall, carried: line => !silent.has(line) })
  cx = {
    chat: { renewConnection: () => { renewed++ }, sendWSEvent: (type: string, payload: unknown) => sent.push([type, payload]) },
    st: { renewals: { count: 0, at: 0 } },
  } as unknown as Cx
})
afterEach(() => {
  installMediaCall(null)
  clock.now = monotonicNow
  vi.restoreAllMocks()
})

/** The connection runs for `ms`, looked at every two seconds, while both lines have something to carry (or not). */
function run(ms: number, { they = true, me = true, watch = watchDeadLines(cx), everyMs = 2000 } = {}) {
  for (let at = 0; at <= ms; at += everyMs) {
    watch(conn as unknown as RTCPeerConnection, report())
    now += everyMs
    if (they) packets += everyMs / 20
    if (me) energy += everyMs / 1e4
  }
  return watch
}

describe('dead lines', () => {
  it('leaves a call alone whose lines all work', () => {
    run(60_000)
    expect(renewed).toBe(0)
  })

  it('renews the connection when packets of a member never reach the worker', () => {
    silent.add(theirs.receiver)
    run(DEAD_AFTER_MS + 2000)
    expect(renewed).toBe(1)
    expect(sent).toEqual([['webrtc_diag', { event: 'dead_lines', lines: 1, renewal: 1 }]])
  })

  it('renews the connection when what I say never reaches the worker', () => {
    silent.add(mine.sender)
    run(DEAD_AFTER_MS + 2000)
    expect(renewed).toBe(1)
  })

  it('does not take a line for dead that has nothing to carry', () => {
    silent.add(mine.sender).add(theirs.receiver)
    run(600_000, { they: false, me: false })
    expect(renewed).toBe(0)
  })

  it('waits its time from the moment somebody speaks, not from the join', () => {
    silent.add(theirs.receiver)
    const watch = run(600_000, { they: false })
    run(4000, { watch })
    expect(renewed).toBe(0)
    run(DEAD_AFTER_MS, { watch })
    expect(renewed).toBe(1)
  })

  it('does not judge by a single look of a page in the background, where looks are ten seconds apart', () => {
    silent.add(theirs.receiver)
    const watch = run(600_000, { they: false, everyMs: 10_000 })
    packets += 500
    run(0, { watch, everyMs: 10_000 })
    expect(renewed).toBe(0)
    run(10_000, { watch, everyMs: 10_000 })
    expect(renewed).toBe(1)
  })

  it('gives a line its time also when the open panel looks every second', () => {
    silent.add(theirs.receiver)
    const watch = run(DEAD_AFTER_MS - 1000, { everyMs: 1000 })
    expect(renewed).toBe(0)
    run(2000, { watch, everyMs: 1000 })
    expect(renewed).toBe(1)
  })

  it('does not take a few stray packets for a voice', () => {
    silent.add(theirs.receiver)
    const watch = watchDeadLines(cx)
    for (let i = 0; i < 40; i++) {
      packets++
      run(0, { watch, they: false, me: false })
    }
    expect(renewed).toBe(0)
  })

  it('does not count packets without a payload, which any member could send', () => {
    silent.add(theirs.receiver)
    payload = 0
    run(60_000)
    expect(renewed).toBe(0)
  })

  it('does not judge a connection that is not up', () => {
    silent.add(theirs.receiver)
    conn.connectionState = 'disconnected'
    run(60_000)
    expect(renewed).toBe(0)
  })

  it('renews at most once a minute and three times in a call, however long the lines stay dead', () => {
    silent.add(theirs.receiver)
    const watch = run(RENEWAL_GAP_MS - 4000)
    expect(renewed).toBe(1)
    run(8000, { watch })
    expect(renewed).toBe(2)
    run(20 * RENEWAL_GAP_MS)
    expect(renewed).toBe(RENEWALS_PER_CALL)
  })

  it('judges nothing when the call cannot tell', () => {
    installMediaCall(permissiveMediaCall)
    run(60_000)
    expect(renewed).toBe(0)
  })
})
