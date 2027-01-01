// What the fourth probe runs inside the page. Every function is handed to the browser as it is: nothing from outside it.

export interface Tap { reads: number, peak: number, firstReadAt: number, firstSoundAt: number }
/** How the next page gets its microphone: `waitMs` is what the app waits, `earlyMs` when the probe opens it for the app (0: the app opens it itself). */
export interface Round { waitMs: number, earlyMs: number }
export interface Watch {
  tap: Tap, startedAt: number, hideAt: number
  /** The browser was asked, and gave. */
  opened: number, askedAt: number, grantedAt: number
  /** The app asked. */
  wanted: number, wantedAt: number, sameConstraints: boolean | null
  captures: MediaStream[]
}
declare global { interface Window { __mic: Watch } }

/** The repair waits this long after the last page went away (HANDOVER_MS in web/src/talk/composables/webrtc/micHandover.ts). */
export const REPAIR_MS = 1500

/**
 * Runs before the page's own scripts. The test leaves the round of the next page in `probe_round`.
 * - The wait of the app: it waits until 1.5 s after the moment in the note of the page before it, so a note that is made
 *   older by 1.5 s is a page without the repair. Nothing else differs, and the product has no switch.
 * - The early question: how soon the app asks depends on the speed of the machine. So the probe asks the browser itself,
 *   `earlyMs` after the old page went, with the constraints the app used in the page before, and hands that stream to
 *   the app when it asks for the first time. Everything after that is the app's own.
 * It adds no audio node: the peak is read from the buffer the page itself reads from its tap on the capture
 * (rawSilence.ts), so looking changes nothing.
 * `deadBelowMs` is for a rehearsal in another browser, which then calls itself Safari and gives zeros to who asks sooner.
 */
export function watchMicrophone({ repairMs, deadBelowMs }: { repairMs: number, deadBelowMs: number | null }) {
  const devices = navigator.mediaDevices
  if (!devices) return
  const NOTE = 'mnema.voice.session', CONSTRAINTS = 'probe_constraints'
  let round: Round = { waitMs: repairMs, earlyMs: 0 }, hideAt = 0, kept: string | null = null
  try {
    round = JSON.parse(sessionStorage.getItem('probe_round') ?? 'null') ?? round
    kept = sessionStorage.getItem(CONSTRAINTS)
    const note = JSON.parse(sessionStorage.getItem(NOTE) ?? 'null')
    if (note) {
      hideAt = note.ts
      sessionStorage.setItem(NOTE, JSON.stringify({ ...note, ts: note.ts - (repairMs - round.waitMs) }))
    }
  } catch { return }
  if (deadBelowMs !== null) Object.defineProperty(navigator, 'userAgent', { value: 'AppleWebKit/605.1.15 (rehearsal)' })
  const native = devices.getUserMedia.bind(devices)
  const w: Watch = window.__mic = { tap: { reads: 0, peak: 0, firstReadAt: 0, firstSoundAt: 0 }, startedAt: Date.now(), hideAt, opened: 0, askedAt: 0, grantedAt: 0, wanted: 0, wantedAt: 0, sameConstraints: null, captures: [] }
  const zeros = () => {
    const ctx = new AudioContext(), source = ctx.createConstantSource(), line = ctx.createMediaStreamDestination()
    source.offset.value = 0
    source.connect(line)
    source.start()
    return line.stream
  }
  const open = async (constraints: MediaStreamConstraints) => {
    w.opened++
    w.askedAt = Date.now()
    const stream = deadBelowMs !== null && hideAt && w.askedAt - hideAt < deadBelowMs ? zeros() : await native(constraints)
    w.grantedAt = Date.now()
    w.captures.push(stream)
    return stream
  }
  let early: Promise<MediaStream> | null = null
  if (round.earlyMs && hideAt && kept) {
    const constraints = JSON.parse(kept) as MediaStreamConstraints
    early = new Promise<void>(resolve => setTimeout(resolve, hideAt + round.earlyMs - Date.now())).then(() => open(constraints))
    // The app hears of a refusal when it asks.
    early.catch(() => undefined)
  }
  devices.getUserMedia = async (constraints) => {
    if (!constraints?.audio) return native(constraints as MediaStreamConstraints)
    w.wanted++
    w.wantedAt = Date.now()
    const text = JSON.stringify(constraints)
    sessionStorage.setItem(CONSTRAINTS, text)
    const given = early
    early = null
    if (!given) return open(constraints)
    w.sameConstraints = text === kept
    return given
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
  const sent = window.__pcs?.at(-1)?.getSenders().map(sender => sender.track).find(t => t?.kind === 'audio')
  const since = (at: number) => at && w.hideAt ? at - w.hideAt : null
  return {
    verdict, peak: Number(w.tap.peak.toFixed(3)), soundAfterMs: w.tap.firstSoundAt ? w.tap.firstSoundAt - Math.max(w.grantedAt, w.wantedAt) : null,
    // After the end of the page before it: this one began, the browser was asked and gave, and the app asked.
    newPageMs: since(w.startedAt), askedMs: since(w.askedAt), grantedMs: since(w.grantedAt), appAskedMs: since(w.wantedAt),
    // Once each: one capture, and the app did not open another.
    opened: w.opened, appAsked: w.wanted, sameConstraints: w.sameConstraints,
    track: track ? [track.readyState, track.muted, track.enabled, track.label] : null, sent: sent ? [sent.readyState, sent.enabled] : null,
  }
}

/** Energy of the sound this page gets from the others within `ms`. */
export async function energyIn(ms: number) {
  const read = async () => {
    let energy = 0
    ;(await window.__pcs?.at(-1)?.getStats())?.forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'audio') energy += s.totalAudioEnergy || 0 })
    return energy
  }
  const before = await read()
  await new Promise(r => setTimeout(r, ms))
  return Number((await read() - before).toFixed(6))
}
