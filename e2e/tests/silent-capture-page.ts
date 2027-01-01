// What the second probe runs inside the page. Every function is handed to the browser as it is: nothing from outside it.

export interface Options { refuseReopening?: boolean, delayMs?: number, echoOff?: boolean, listenOnly?: boolean, forceDead?: boolean }
export interface Tap { reads: number, peak: number, firstReadAt: number, firstSoundAt: number }
export interface Watch {
  tap: Tap, asked: number, askedAt: number, grantedAt: number, refused: number, startedAt: number
  captures: MediaStream[], native: (c: MediaStreamConstraints) => Promise<MediaStream>
  old: { hideAt: number, before: string[], after?: string[] } | null
}
declare global { interface Window { __mic: Watch } }

/**
 * Runs before the page's own scripts. It adds no audio node: the peak is read from the buffer the page itself reads from
 * its tap on the capture (rawSilence.ts), so looking changes nothing.
 */
export function watchMicrophone(options: Options) {
  const devices = navigator.mediaDevices
  if (!devices) return
  const KEY = 'probe_old_page'
  let old: Watch['old'] = null
  try {
    old = JSON.parse(sessionStorage.getItem(KEY) ?? 'null')
    sessionStorage.removeItem(KEY)
    if (options.echoOff) localStorage.setItem('mnema_echo', 'false')
  } catch { return }
  const native = devices.getUserMedia.bind(devices)
  const w: Watch = window.__mic = { tap: { reads: 0, peak: 0, firstReadAt: 0, firstSoundAt: 0 }, asked: 0, askedAt: 0, grantedAt: 0, refused: 0, startedAt: Date.now(), captures: [], native, old }
  const round = Number(sessionStorage.getItem('probe_round') ?? 0)
  sessionStorage.setItem('probe_round', String(round + 1))
  const zeros = () => {
    const ctx = new AudioContext(), source = ctx.createConstantSource(), line = ctx.createMediaStreamDestination()
    source.offset.value = 0
    source.connect(line)
    source.start()
    return line.stream
  }
  devices.getUserMedia = async (constraints) => {
    if (!constraints?.audio) return native(constraints as MediaStreamConstraints)
    if (options.listenOnly) throw new DOMException('the probe lets this one only listen', 'NotFoundError')
    w.asked++
    // The page opens a dead microphone again by itself; here that would run into what the probe tries.
    if (w.asked > 1 && options.refuseReopening) { w.refused++; throw new DOMException('refused by the probe', 'NotReadableError') }
    if (options.delayMs) await new Promise(r => setTimeout(r, options.delayMs))
    w.askedAt = Date.now()
    const stream = options.forceDead && round % 2 === 1 ? zeros() : await native(constraints)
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
  const states = () => w.captures.flatMap(s => s.getTracks().map(t => t.readyState))
  // This listener is the first, so it sees the tracks before the page lets them go; unload comes after all of them.
  addEventListener('pagehide', () => { sessionStorage.setItem(KEY, JSON.stringify({ hideAt: Date.now(), before: states() })) })
  addEventListener('unload', () => {
    const note = JSON.parse(sessionStorage.getItem(KEY) ?? 'null')
    if (note) sessionStorage.setItem(KEY, JSON.stringify({ ...note, after: states() }))
  })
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
  const since = (at: number) => at && w.old ? at - w.old.hideAt : null
  return {
    verdict, peak: Number(w.tap.peak.toFixed(3)), soundAfterMs: w.tap.firstSoundAt ? w.tap.firstSoundAt - w.grantedAt : null,
    track: track ? [track.readyState, track.muted, track.enabled, track.getSettings().echoCancellation] : null,
    // The old page: its tracks before and after it let them go, and how long after its end the new one asked and got its own.
    old: w.old && { before: w.old.before, after: w.old.after ?? null }, newPageMs: since(w.startedAt), askedMs: since(w.askedAt), grantedMs: since(w.grantedAt),
    playing: window.__pcs?.filter(pc => pc.connectionState === 'connected').flatMap(pc => pc.getReceivers()).filter(r => r.track.kind === 'audio' && !r.track.muted).length ?? 0,
  }
}

/** In a call whose microphone is dead (or, as a control, alive): what brings sound? `turn` changes the order from round to round. */
export async function tryWays(turn: number) {
  const w = window.__mic
  const audio = { channelCount: 1, sampleRate: 48000, echoCancellation: true, noiseSuppression: false, autoGainControl: false }
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
  const found: Record<string, number | string> = {}
  const attempt = async (name: string, run: () => Promise<number>) => {
    found[name] = await Promise.race([run(), wait(5000).then(() => 'timeout')]).catch((e: unknown) => String(e).slice(0, 80))
  }
  const peakOf = async (stream: MediaStream, ms = 700) => {
    const ctx = new AudioContext({ sampleRate: 48000 })
    try {
      void ctx.resume().catch(() => undefined)
      const raw = ctx.createAnalyser(), buffer = new Uint8Array(512)
      raw.fftSize = 512
      ctx.createMediaStreamSource(stream).connect(raw)
      let top = 0
      for (const end = Date.now() + ms; Date.now() < end; await wait(20)) {
        raw.getByteTimeDomainData(buffer)
        for (const v of buffer) top = Math.max(top, Math.abs(v - 128) / 128)
      }
      return Number(top.toFixed(3))
    } finally { void ctx.close().catch(() => undefined) }
  }
  const stop = (stream: MediaStream) => stream.getTracks().forEach(t => t.stop())
  const open = async (constraints: MediaTrackConstraints) => {
    const stream = await w.native({ audio: constraints })
    try { return await peakOf(stream) } finally { stop(stream) }
  }
  const turned = <T>(list: T[]) => list.map((_, i) => list[(i + turn) % list.length] as T)
  const stream = w.captures.at(-1) as MediaStream, track = stream.getAudioTracks()[0] as MediaStreamTrack

  // Is it the capture or its way into Web Audio? The second way goes around Web Audio: the track itself over a connection.
  await attempt('sameTrack', () => peakOf(new MediaStream([track])))
  await attempt('aroundWebAudio', async () => {
    const a = new RTCPeerConnection(), b = new RTCPeerConnection(), player = new Audio()
    try {
      // Chromium counts no energy for a line that nobody plays.
      b.ontrack = (e) => { player.srcObject = new MediaStream([e.track]); void player.play().catch(() => undefined) }
      a.onicecandidate = e => void b.addIceCandidate(e.candidate ?? undefined).catch(() => undefined)
      b.onicecandidate = e => void a.addIceCandidate(e.candidate ?? undefined).catch(() => undefined)
      a.addTrack(track, stream)
      await a.setLocalDescription(); await b.setRemoteDescription(a.localDescription as RTCSessionDescription)
      await b.setLocalDescription(); await a.setRemoteDescription(b.localDescription as RTCSessionDescription)
      await wait(1800)
      let energy = 0
      ;(await b.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'audio') energy += s.totalAudioEnergy || 0 })
      return Number(energy.toFixed(6))
    } finally { player.srcObject = null; a.close(); b.close() }
  })
  await attempt('offAndOn', async () => { track.enabled = false; await wait(150); track.enabled = true; return peakOf(new MediaStream([track])) })
  // A second capture while the page's own goes on.
  const other = async () => {
    const used = track.getSettings().deviceId
    const list = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== used && d.deviceId !== 'default')
    if (!list[0]) throw new Error('no other microphone')
    return open({ ...audio, deviceId: { exact: list[0].deviceId } })
  }
  const beside: [string, () => Promise<number>][] = [['besideSame', () => open(audio)], ['besideEchoOff', () => open({ ...audio, echoCancellation: false })], ['besideOtherDevice', other]]
  for (const [name, run] of turned(beside)) await attempt(name, run)
  await attempt('ownAfterBeside', () => peakOf(new MediaStream([track]), 400))
  // The page's own capture is let go first. 1.5 s is longer than WebKit takes to stop a unit nobody uses.
  const release: [string, () => Promise<number>][] = [
    ['releaseAtOnce', () => open(audio)],
    ['releaseWait', async () => { await wait(1500); return open(audio) }],
    ['releaseWaitEchoOff', async () => { await wait(1500); return open({ ...audio, echoCancellation: false }) }]
  ]
  w.captures.forEach(stop)
  const order = turned(release)
  for (const [name, run] of order) await attempt(name, run)
  // Last, without the voices of the others: all lines of the call closed.
  window.__pcs?.forEach((pc) => { pc.close() })
  await attempt('releaseNoCall', async () => { await wait(1500); return open(audio) })
  return { first: `${turned(beside)[0]?.[0]}, ${order[0]?.[0]}`, found }
}

/** The bare capture on the audio graph of the Talk as it really is: two sources on one capture, a meter, a closed sent track. */
export async function bareCapture({ call }: { call: boolean }) {
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
  const audio = { channelCount: 1, sampleRate: 48000, echoCancellation: true, noiseSuppression: false, autoGainControl: false }
  const stream = await navigator.mediaDevices.getUserMedia({ audio })
  const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
  void ctx.resume().catch(() => undefined)
  const source = ctx.createMediaStreamSource(stream), line = ctx.createMediaStreamDestination()
  source.connect(line)
  const filter = ctx.createBiquadFilter(), meter = ctx.createAnalyser(), raw = ctx.createAnalyser()
  filter.type = 'highpass'
  source.connect(filter); filter.connect(meter)
  raw.fftSize = 512
  ctx.createMediaStreamSource(stream).connect(raw)
  const sent = line.stream.getAudioTracks()[0] as MediaStreamTrack
  sent.enabled = false
  const pcs: RTCPeerConnection[] = []
  addEventListener('pagehide', () => { stream.getTracks().forEach(t => t.stop()); void ctx.close().catch(() => undefined) })
  if (call) {
    // A voice that is played, sent by this page to itself, as in a call: an oscillator one way, the microphone the other.
    const voice = new AudioContext(), tone = voice.createOscillator(), out = voice.createMediaStreamDestination()
    void voice.resume().catch(() => undefined)
    tone.connect(out); tone.start()
    const a = new RTCPeerConnection(), b = new RTCPeerConnection()
    pcs.push(a, b)
    a.onicecandidate = e => void b.addIceCandidate(e.candidate ?? undefined).catch(() => undefined)
    b.onicecandidate = e => void a.addIceCandidate(e.candidate ?? undefined).catch(() => undefined)
    for (const pc of pcs) pc.ontrack = (e) => { const player = new Audio(); player.srcObject = new MediaStream([e.track]); void player.play().catch(() => undefined) }
    a.addTrack(sent); a.addTrack(out.stream.getAudioTracks()[0] as MediaStreamTrack)
    await a.setLocalDescription(); await b.setRemoteDescription(a.localDescription as RTCSessionDescription)
    await b.setLocalDescription(); await a.setRemoteDescription(b.localDescription as RTCSessionDescription)
  }
  const buffer = new Float32Array(512)
  let top = 0
  const began = Date.now()
  while (Date.now() - began < 2500 && top <= 1e-5) {
    raw.getFloatTimeDomainData(buffer)
    for (const v of buffer) top = Math.max(top, Math.abs(v))
    await wait(25)
  }
  const ms = Date.now() - began
  sent.enabled = true
  // A call goes on for a moment before its page is loaded anew.
  if (call) await wait(600)
  const track = stream.getAudioTracks()[0] as MediaStreamTrack
  return { verdict: ctx.state !== 'running' ? 'none' : top > 1e-5 ? 'alive' : 'dead', peak: Number(top.toFixed(3)), ms, state: ctx.state, muted: track.muted, ready: track.readyState, connected: pcs.map(pc => pc.connectionState) }
}
