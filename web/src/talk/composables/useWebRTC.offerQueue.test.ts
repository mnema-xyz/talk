import { describe, it, expect, vi } from 'vitest'
import { present } from '../../media-test.fixture'
import { installHarness, FakePC, SFU_OFFER, grantMic, joined, setup } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

const offerWithOrigin = (session: number, version: number, extra = '') =>
  `v=0\r\no=- ${session} ${version} IN IP4 0.0.0.0\r\n${SFU_OFFER.slice('v=0\r\n'.length)}${extra}`

function holdNextRemoteDescription(pc: FakePC) {
  const original = pc.setRemoteDescription.bind(pc)
  const seen: string[] = []
  let release: (() => void) | undefined
  let hold = true
  pc.setRemoteDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
    seen.push(desc.sdp ?? '')
    if (hold) {
      hold = false
      await new Promise<void>((resolve) => { release = resolve })
    }
    return original(desc)
  })
  return { seen, release: () => present(release)() }
}

describe('useWebRTC queued offer coalescing', () => {
  it('answers 7 identical offers arriving during a stall only once', async () => {
    const { chat, pc, sent } = await joined()
    const before = sent.filter(e => e.type === 'webrtc_answer').length
    const held = holdNextRemoteDescription(pc)

    const base = offerWithOrigin(100, 2)
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: base } })
    await vi.waitFor(() => expect(held.seen).toHaveLength(1))

    // Six SFU retries arrive while the page is stalled, some with newly gathered candidates.
    for (let i = 1; i <= 6; i++) {
      const retry = offerWithOrigin(100, 2, `a=candidate:${i} 1 udp 1 127.0.0.1 9 typ host\r\n`)
      chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: retry } })
    }

    held.release()
    await vi.waitFor(() => expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(before + 1))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(held.seen).toHaveLength(1)
    expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(before + 1)
  })

  it('answers a synchronous burst of 7 identical offers only once', async () => {
    const { chat, pc, sent } = await joined()
    const before = sent.filter(e => e.type === 'webrtc_answer').length
    const setRemote = vi.spyOn(pc, 'setRemoteDescription')

    const offer = offerWithOrigin(101, 2)
    for (let i = 0; i < 7; i++) {
      chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offer } })
    }

    await vi.waitFor(() => expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(before + 1))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(setRemote).toHaveBeenCalledTimes(1)
    expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(before + 1)
  })

  it('answers the same offer again when it arrives after the answer was sent', async () => {
    const { chat, sent } = await joined()
    const before = sent.filter(e => e.type === 'webrtc_answer').length
    const offer = offerWithOrigin(102, 2)

    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offer } })
    await vi.waitFor(() => expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(before + 1))

    // Lost answer: the SFU resends the identical offer after the first answer went out.
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offer } })
    await vi.waitFor(() => expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(before + 2))
  })

  it('answers a resent offer that arrives right after the answer while post-answer tuning runs', async () => {
    const { rtc, chat, sent } = setup()
    const join = rtc.joinVoiceChannel('ch-1')
    await grantMic()
    await join
    const pc = present(FakePC.instances.at(-1))
    let finishTuning: (() => void) | undefined
    const originalSetRemote = pc.setRemoteDescription.bind(pc)
    pc.setRemoteDescription = async (desc) => {
      await originalSetRemote(desc)
      if (!finishTuning) {
        present(pc.senders[0]).setParameters.mockImplementationOnce(() => new Promise<void>((resolve) => { finishTuning = resolve }))
      }
    }

    const offer = offerWithOrigin(103, 2)
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offer } })
    await vi.waitFor(() => expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(1))
    await vi.waitFor(() => expect(finishTuning).toBeTypeOf('function'))

    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offer } })
    present(finishTuning)()
    await vi.waitFor(() => expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(2))
  })

  it('lets a newer waiting offer replace an older waiting offer', async () => {
    const { chat, pc, sent } = await joined()
    const before = sent.filter(e => e.type === 'webrtc_answer').length
    const held = holdNextRemoteDescription(pc)

    const offer1 = offerWithOrigin(104, 2)
    const offer2 = offerWithOrigin(104, 3)
    const offer3 = offerWithOrigin(104, 4)
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offer1 } })
    await vi.waitFor(() => expect(held.seen).toHaveLength(1))

    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offer2 } })
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offer3 } })
    held.release()

    await vi.waitFor(() => expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(before + 2))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(held.seen).toHaveLength(2)
    expect(held.seen.some(sdp => sdp.includes('o=- 104 3 '))).toBe(false)
    expect(pc.remoteDescription?.sdp).toContain('o=- 104 4 ')
  })

  it('drops queued offers when the connection and join generation change', async () => {
    const { rtc, chat, sent } = setup()
    const firstJoin = rtc.joinVoiceChannel('ch-1')
    await grantMic()
    await firstJoin
    const firstPc = present(FakePC.instances.at(-1))
    const held = holdNextRemoteDescription(firstPc)

    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offerWithOrigin(200, 2) } })
    await vi.waitFor(() => expect(held.seen).toHaveLength(1))
    // Queue a newer offer behind the stalled one, then switch to a new call/connection.
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offerWithOrigin(200, 3) } })

    rtc.leaveVoiceChannel()
    const secondJoin = rtc.joinVoiceChannel('ch-2')
    await grantMic()
    await secondJoin
    const secondPc = present(FakePC.instances.at(-1))
    expect(secondPc).not.toBe(firstPc)

    held.release()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(0)

    // The replacement connection answers its own fresh offer without interference from the old drain.
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offerWithOrigin(300, 2) } })
    await vi.waitFor(() => expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(1))
    expect(secondPc.remoteDescription?.sdp).toContain('o=- 300 2 ')
  })

  it('answers on the new connection while a step of the closed one never ends', async () => {
    const { rtc, chat, sent } = setup()
    const firstJoin = rtc.joinVoiceChannel('ch-1')
    await grantMic()
    await firstJoin
    const held = holdNextRemoteDescription(present(FakePC.instances.at(-1)))
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offerWithOrigin(400, 2) } })
    await vi.waitFor(() => expect(held.seen).toHaveLength(1))

    // A browser never settles what a closed connection was doing.
    rtc.leaveVoiceChannel()
    const secondJoin = rtc.joinVoiceChannel('ch-2')
    await grantMic()
    await secondJoin
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: offerWithOrigin(500, 2) } })
    await vi.waitFor(() => expect(sent.filter(e => e.type === 'webrtc_answer')).toHaveLength(1))
  })
})
