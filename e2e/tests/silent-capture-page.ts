// What the third probe runs inside the page. Every function is handed to the browser as it is: nothing from outside it.

export interface Tap { reads: number, peak: number, firstReadAt: number, firstSoundAt: number }
export interface Watch {
  tap: Tap, asked: number, askedAt: number, grantedAt: number, startedAt: number, hideAt: number, waitMs: number
  captures: MediaStream[]
}
declare global { interface Window { __mic: Watch } }

/** The repair waits this long after the last page went away (HANDOVER_MS in web/src/talk/composables/webrtc/micHandover.ts). */
export const REPAIR_MS = 1500

/**
 * Runs before the page's own scripts. The switch of the repair: the page waits until 1.5 s after the moment in the note
 * of the page before it, so a note that is made older by 1.5 s is a page without the repair, and one made older by
 * 0.5 s a page that waits 1 s. Nothing else differs, and the product has no switch. The test leaves the wait of the next
 * page in `probe_wait`.
 * It adds no audio node: the peak is read from the buffer the page itself reads from its tap on the capture
 * (rawSilence.ts), so looking changes nothing.
 * `rehearsal`: for trying the probe in another browser, which then calls itself Safari and gives zeros without the repair.
 */
export function watchMicrophone({ repairMs, rehearsal }: { repairMs: number, rehearsal: boolean }) {
  const devices = navigator.mediaDevices
  if (!devices) return
  const NOTE = 'mnema.voice.session'
  let waitMs = repairMs, hideAt = 0
  try {
    waitMs = Number(sessionStorage.getItem('probe_wait') ?? repairMs)
    const note = JSON.parse(sessionStorage.getItem(NOTE) ?? 'null')
    if (note) {
      hideAt = note.ts
      sessionStorage.setItem(NOTE, JSON.stringify({ ...note, ts: note.ts - (repairMs - waitMs) }))
    }
  } catch { return }
  if (rehearsal) Object.defineProperty(navigator, 'userAgent', { value: 'AppleWebKit/605.1.15 (rehearsal)' })
  const native = devices.getUserMedia.bind(devices)
  const w: Watch = window.__mic = { tap: { reads: 0, peak: 0, firstReadAt: 0, firstSoundAt: 0 }, asked: 0, askedAt: 0, grantedAt: 0, startedAt: Date.now(), hideAt, waitMs, captures: [] }
  const zeros = () => {
    const ctx = new AudioContext(), source = ctx.createConstantSource(), line = ctx.createMediaStreamDestination()
    source.offset.value = 0
    source.connect(line)
    source.start()
    return line.stream
  }
  devices.getUserMedia = async (constraints) => {
    if (!constraints?.audio) return native(constraints as MediaStreamConstraints)
    w.asked++
    w.askedAt = Date.now()
    const stream = rehearsal && waitMs === 0 ? zeros() : await native(constraints)
    w.grantedAt = Date.now()
    w.captures.push(stream)
    return stream
  }
  const read = AnalyserNode.prototype.getFloatTimeDomainData
  AnalyserNode.prototype.getFloatTimeDomainData = function (buffer) {
    read.call(this, buffer)
    w.tap.reads++
    w.tap.firstReadAt ||= Date.now()
    for (const v of buffer) w.tap.peak = Math.max(w.tap.peak, Math.abs(v))
    if (w.tap.peak > 1e-5) w.tap.firstSoundAt ||= Date.now()
  }
}

/** Waits until the page's own tap has heard something, or has read nothing but zeros for `zerosMs`. */
export async function judge({ zerosMs, limitMs }: { zerosMs: number, limitMs: number }) {
  const w = window.__mic, end = Date.now() + limitMs
  let verdict = 'none'
  while (Date.now() < end) {
    if (w.tap.firstSoundAt) { verdict = 'alive'; break }
    if (w.tap.firstReadAt && Date.now() - w.tap.firstReadAt >= zerosMs) { verdict = 'dead'; break }
    await new Promise(r => setTimeout(r, 50))
  }
  const track = w.captures.at(-1)?.getAudioTracks()[0]
  const since = (at: number) => at && w.hideAt ? at - w.hideAt : null
  return {
    verdict, peak: Number(w.tap.peak.toFixed(3)), soundAfterMs: w.tap.firstSoundAt ? w.tap.firstSoundAt - w.grantedAt : null,
    // How long after the end of the page before it this one began, asked for the microphone and got it.
    newPageMs: since(w.startedAt), askedMs: since(w.askedAt), grantedMs: since(w.grantedAt), asked: w.asked,
    track: track ? [track.readyState, track.muted, track.enabled] : null,
  }
}
