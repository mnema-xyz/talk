/**
 * Firefox lists H.264 among what it can send, but encodes it with a Cisco
 * OpenH264 module it downloads on first use. Where that module is missing or
 * blocked, the encoder never produces a frame and a screen share stays black
 * without any error, so Firefox keeps the VP8 it encodes itself.
 */
function usesOptionalH264Module(userAgent: string): boolean {
  return /\bFirefox\//i.test(userAgent)
}

/** Whether this browser can send H.264 at all (not whether in hardware; the stream diagnostics report that). */
export function canSendH264(userAgent: string = globalThis.navigator?.userAgent ?? ''): boolean {
  if (usesOptionalH264Module(userAgent)) return false
  try {
    const caps = globalThis.RTCRtpSender?.getCapabilities?.('video')
    return !!caps?.codecs?.some(c => /^video\/h264$/i.test(c.mimeType))
  } catch (err) {
    void err
    return false
  }
}

// The profiles the server offers, in the order a screen is sent with (the most widely decoded first).
const H264_PROFILES = ['42e01f', '42001f', '4d001f', '64001f'] as const
/** What a screen usually is, to ask the browser about: 1080p at 30 frames a second. */
const TYPICAL_SCREEN = { width: 1920, height: 1080, framerate: 30, bitrate: 5_000_000 }
/** How long the browser may take to say which encoder it would use, before a call goes on without the answer. */
export const ENCODER_ANSWER_MS = 1000

async function encodesInHardware(profile: string): Promise<boolean> {
  const contentType = `video/H264;level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}`
  const info = await navigator.mediaCapabilities.encodingInfo({ type: 'webrtc', video: { contentType, ...TYPICAL_SCREEN } })
  return info.supported && info.powerEfficient
}

/** The profiles this device encodes in hardware; null when the browser cannot say. */
async function hardwareProfiles(): Promise<string[] | null> {
  const unanswered = new Promise<null>(resolve => { setTimeout(() => resolve(null), ENCODER_ANSWER_MS) })
  const answers = Promise.all(H264_PROFILES.map(encodesInHardware)).then(hardware => H264_PROFILES.filter((_, i) => hardware[i]))
  return Promise.race([answers.catch(() => null), unanswered])
}

/**
 * The H.264 profiles a screen goes out in, best first; none where VP8 is the
 * better choice. Which profile has a hardware encoder differs by device and
 * browser version (Chrome on a Mac encodes constrained baseline in software
 * and plain baseline in hardware), and the software H.264 encoder answers a
 * moving picture that is to stay sharp with a key frame for every frame, a
 * slideshow. So only a hardware encoder counts, and VP8 carries the screen
 * without one. A browser that cannot say keeps every profile.
 */
export async function screenH264Profiles(): Promise<readonly string[]> {
  if (!canSendH264()) return []
  return (await hardwareProfiles()) ?? H264_PROFILES
}
