import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canSendH264, ENCODER_ANSWER_MS, screenH264Profiles } from './h264Support'

const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'
const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0'

function stubCodecs(mimeTypes: string[] | 'throws') {
  vi.stubGlobal('RTCRtpSender', {
    getCapabilities: () => {
      if (mimeTypes === 'throws') throw new Error('unsupported')
      return { codecs: mimeTypes.map(mimeType => ({ mimeType })) }
    },
  })
}

describe('canSendH264', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('is true where the browser lists H.264 to send', () => {
    stubCodecs(['video/VP8', 'video/H264'])
    expect(canSendH264(CHROME)).toBe(true)
    expect(canSendH264(SAFARI)).toBe(true)
  })

  it('is false where the browser does not list it', () => {
    stubCodecs(['video/VP8', 'video/VP9'])
    expect(canSendH264(CHROME)).toBe(false)
  })

  it('is false in Firefox, whose H.264 encoder may not be installed', () => {
    stubCodecs(['video/VP8', 'video/H264'])
    expect(canSendH264(FIREFOX)).toBe(false)
  })

  it('is false when the capabilities cannot be read', () => {
    stubCodecs('throws')
    expect(canSendH264(CHROME)).toBe(false)
    vi.stubGlobal('RTCRtpSender', undefined)
    expect(canSendH264(CHROME)).toBe(false)
  })
})

describe('screenH264Profiles', () => {
  beforeEach(() => stubCodecs(['video/VP8', 'video/H264']))
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  /** A browser that encodes these profiles in hardware and the others in software. */
  function stubEncoders(answer: (profile: string) => Promise<Partial<MediaCapabilitiesInfo>>) {
    const encodingInfo = vi.fn(({ video }: MediaEncodingConfiguration) => answer(/profile-level-id=(\w+)/.exec(video?.contentType ?? '')?.[1] ?? ''))
    vi.stubGlobal('navigator', { userAgent: CHROME, mediaCapabilities: { encodingInfo } })
    return encodingInfo
  }
  const inHardware = (...profiles: string[]) => stubEncoders(async p => ({ supported: true, powerEfficient: profiles.includes(p) }))

  it('leaves out a profile the browser encodes in software: Chrome on a Mac has no hardware for constrained baseline', async () => {
    inHardware('42001f', '4d001f', '64001f')
    expect(await screenH264Profiles()).toEqual(['42001f', '4d001f', '64001f'])
  })

  it('keeps constrained baseline first where it runs in hardware', async () => {
    const asked = inHardware('42e01f', '42001f')
    expect(await screenH264Profiles()).toEqual(['42e01f', '42001f'])
    expect(asked).toHaveBeenCalledWith(expect.objectContaining({ type: 'webrtc' }))
  })

  it('is empty without a hardware encoder or without H.264, so the screen goes out as VP8', async () => {
    inHardware()
    expect(await screenH264Profiles()).toEqual([])
    inHardware('42e01f')
    stubCodecs(['video/VP8'])
    expect(await screenH264Profiles()).toEqual([])
  })

  it('keeps every profile when the browser refuses the question, has no answer or never gives one', async () => {
    const all = ['42e01f', '42001f', '4d001f', '64001f']
    stubEncoders(() => Promise.reject(new TypeError('webrtc is not a type')))
    expect(await screenH264Profiles()).toEqual(all)
    vi.stubGlobal('navigator', { userAgent: CHROME })
    expect(await screenH264Profiles()).toEqual(all)
    vi.useFakeTimers()
    stubEncoders(() => new Promise(() => {}))
    const waiting = screenH264Profiles()
    await vi.advanceTimersByTimeAsync(ENCODER_ANSWER_MS)
    expect(await waiting).toEqual(all)
  })
})
