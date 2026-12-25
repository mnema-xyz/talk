import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { present } from '../../media-test.fixture'
import { audioElements, comesBack, fakeTrack, installHarness, joined, negotiate, remoteStreamFor } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

function show(state: DocumentVisibilityState) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  document.dispatchEvent(new Event('visibilitychange'))
}

/** Safari as measured (27.2): in the background only a player starts that was loaded or played in front; others say nothing. */
const starts = new WeakSet<HTMLAudioElement>()
beforeEach(() => {
  show('visible')
  const PlainAudio = globalThis.Audio
  vi.stubGlobal('Audio', function () {
    const player = new PlainAudio()
    const inFront = () => { if (document.visibilityState === 'visible') starts.add(player) }
    player.load = vi.fn(inFront)
    player.play = vi.fn(async () => { inFront() })
    return player
  })
})
afterEach(() => { show('visible') })

/** Who is heard: their player holds a stream and starts. */
const heard = () => audioElements.filter(player => player.srcObject && starts.has(player)).map(player => player.dataset.streamId)
const speak = (pc: Awaited<ReturnType<typeof negotiate>>, id: string) => {
  const track = fakeTrack()
  present(pc.ontrack)({ track, streams: [remoteStreamFor(id)] })
  return track
}

describe('a voice that begins while the page is in the background', () => {
  it('is heard, whoever comes', async () => {
    const { pc } = await joined()
    show('hidden')
    for (const id of ['alice', 'bob']) speak(pc, id)
    expect(heard()).toEqual(['alice', 'bob'])
  })

  it('is heard again after the server restarted, everybody of a large Talk, twice in a row', async () => {
    const { rtc, pc } = await joined()
    const many = Array.from({ length: 20 }, (_, i) => `member-${i}`)
    for (const id of many) speak(pc, id)
    show('hidden')
    for (let restart = 0; restart < 2; restart++) {
      await comesBack(rtc)
      const next = await negotiate()
      expect(heard()).toEqual([])
      for (const id of many) speak(next, id)
      expect(heard().sort()).toEqual([...many].sort())
    }
  })

  it('is heard at its own volume in a player that was somebody else\'s and amplified', async () => {
    const { voice, pc } = await joined()
    voice.setUserVolume('alice', 150)
    const track = speak(pc, 'alice')
    const player = present(audioElements.at(-1))
    expect(player.muted).toBe(true)
    show('hidden')
    present(track.onended).call(track, new Event('ended'))
    // The players that were kept ready come first.
    for (let i = 0; i < 100 && !player.srcObject; i++) {
      voice.setUserVolume(`new-${i}`, 40)
      speak(pc, `new-${i}`)
    }
    expect(player.dataset.streamId).toMatch(/^new-/)
    expect(player.muted).toBe(false)
    expect(player.volume).toBeCloseTo(0.4)
  })
})
