// A call whose lines are connected and carry nothing gets a new connection by itself (webrtc/deadLines.ts).
import { afterEach, expect, it, vi } from 'vitest'
import type { MediaStat } from '../lib/mediaStats'
import { comesBack, FakePC, installHarness, installRecordingCall, joined } from './useWebRTC.harness.fixture'
import { present } from '../../media-test.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()
afterEach(() => { vi.useRealTimers() })

/** Another member's packets keep arriving on line 0, 50 a second. */
function receiving(pc: FakePC) {
  const start = Date.now()
  pc.connectionState = 'connected'
  pc.getStats = async () => new Map<string, MediaStat>([['in', { id: 'in', type: 'inbound-rtp', kind: 'audio', mid: '0', bytesReceived: (Date.now() - start) * 6 }]])
}

it('resumes the call on a new connection, and leaves it alone once that one works', async () => {
  const call = Object.assign(installRecordingCall(), { carried: vi.fn(() => false) })
  const { chat, rtc, pc, sent } = await joined()
  const renew = vi.fn()
  chat.renewConnection = renew
  vi.useFakeTimers()
  // The polling of this connection began on the real clock; a resume starts it anew on this one.
  await comesBack(rtc)
  const second = present(FakePC.instances.at(-1))
  expect(second).not.toBe(pc)
  second.transceivers = pc.transceivers
  receiving(second)
  await vi.advanceTimersByTimeAsync(12_000)
  expect(renew).toHaveBeenCalledTimes(1)
  expect(sent.filter(event => event.type === 'webrtc_diag' && (event.payload as { event?: string }).event === 'dead_lines')).toHaveLength(1)

  // What App.vue does once the new socket is up. The new connection works.
  await comesBack(rtc)
  expect(sent.filter(event => event.type === 'voice_join').at(-1)?.payload).toMatchObject({ channel_id: 'ch-1', resume: true })
  // The old one still says that it is connected. Going on with it would keep its dead lines.
  expect(sent.filter(event => event.type === 'voice_join').at(-1)?.payload).not.toHaveProperty('keep_media')
  const third = present(FakePC.instances.at(-1))
  expect(third).not.toBe(second)
  third.transceivers = pc.transceivers
  receiving(third)
  call.carried.mockReturnValue(true)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(renew).toHaveBeenCalledTimes(1)
})
