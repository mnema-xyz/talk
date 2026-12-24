// What runs inside every member's page before the app's own scripts: test devices, and a probe that only looks. The probe
// never clicks or changes anything in the app, and it sends its readings by itself, because a question asked through the
// driver could count as the click that lets a browser play sound. gate.ts sends the source of these functions, so they use
// nothing outside themselves.

/** One incoming sound line: counters of the browser, they only grow. e = energy, s = samples from packets, pl = all samples played, pk = packets. */
export interface Line { k: string, e: number, s: number, pl: number, pk: number }
/** What a picture shows now: w = width, l = mean brightness, v = contrast, h = a number that changes with the picture, f = frames shown. */
export interface Picture { w: number, l: number, v: number, h: number, f: number }

export interface Look {
  t: number
  /** Which load of the page this is. */
  load: number
  me: string | null
  sock: boolean
  talk: string | null
  conn: string[]
  /** Connections ever made by this load of the page. */
  made: number
  blocked: boolean
  muted: boolean
  cam: boolean
  share: boolean
  epoch: number | null
  code: string
  listed: string[]
  holders: number
  /** Who sends a camera / a screen, as the server says. */
  cams: string[]
  screens: string[]
  /** Whose tile is on screen, at least in part: the app has the others' cameras switched off. */
  seen: string[]
  capped: string[]
  unreadable: string[]
  /** Sound by speaker; the sound of a screen is under 'screen:<id>'. */
  lines: Record<string, Line[]>
  mic: number | null
  tiles: Record<string, Picture | null>
  stage: { source: string, picture: Picture | null } | null
  /** Players that would not be heard: paused, muted or at volume 0. */
  still: string[]
  /** How far each player has played, in seconds: a counter that stands still is silence, whatever arrives. */
  played: Record<string, number>
  hidden: boolean
  focus: boolean
  /** The states of the page's audio contexts that are not closed. */
  contexts: string[]
  /** Incoming video lines: codec, frames decoded, width. */
  videos: { codec: string, frames: number, width: number }[]
  linked: boolean
  /** What the page said (console, errors, permission questions) since the last reading. */
  notes: string[]
  players: number
  toasts: string[]
}

declare global { interface Window { __notes?: string[], __contexts?: AudioContext[] } }

interface AppState {
  auth?: { user?: { id?: string } | null }
  socket?: { isConnected?: boolean }
  toast?: { toasts?: { text?: string }[] }
  voice?: {
    currentChannelId?: string | null
    mediaLinked?: boolean, audioBlocked?: boolean, isMuted?: boolean, isCameraOn?: boolean, isScreenSharing?: boolean
    channelUsers?: Record<string, Record<string, unknown>>
    mediaState?: Record<string, { channel_id?: string, camera?: boolean, screen?: boolean }>
    cappedCameras?: Record<string, true>, unreadableSince?: Record<string, number>
    mediaVerification?: { epoch: number, code: string, members: string[] } | null
  }
}

/**
 * Test devices and settings of a member. `__who` is the member's letter, set once by the plain page (gate.ts): S is the
 * browser under test and keeps the app's own defaults wherever that does not hide what is measured. `__ask` answers the
 * browser's question for the microphone as a person might: `late:<ms>` or `deny`.
 */
export function installDevices(): void {
  let who = ''
  let ask = ''
  const notes: string[] = window.__notes = []
  const note = (text: string) => { if (notes.length < 60) notes.push(`${Math.round(performance.now())} ${text.slice(0, 400)}`) }
  try {
    who = localStorage.getItem('__who') ?? ''
    ask = localStorage.getItem('__ask') ?? ''
    if (localStorage.getItem('__defaults') === null) {
      // The AI noise filter and the echo canceller cost much processor time per member and would work on a test sound.
      localStorage.setItem('mnema_noise', 'off')
      localStorage.setItem('mnema_echo', 'false')
      // A test microphone is partly a steady tone, which the encoder may take for silence.
      localStorage.setItem('mnema_dtx', 'false')
    }
  } catch { return }
  for (const level of ['warn', 'error'] as const) {
    const plain = console[level].bind(console)
    console[level] = (...args: unknown[]) => { note(`${level}: ${args.map(String).join(' ')}`); plain(...args) }
  }
  window.addEventListener('error', event => note(`page error: ${event.message}`))
  window.addEventListener('unhandledrejection', event => note(`page rejection: ${String(event.reason)}`))
  const contexts: AudioContext[] = window.__contexts = []
  const Context = window.AudioContext
  window.AudioContext = class extends Context {
    constructor(...args: ConstructorParameters<typeof AudioContext>) {
      super(...args)
      contexts.push(this)
    }
  }
  const media = window.MediaDevices?.prototype
  if (!media) return
  const getUserMedia = media.getUserMedia
  media.getUserMedia = async function (constraints) {
    // A small camera for the others: they share one machine with the browser under test.
    if (who !== 'S' && constraints && typeof constraints.video === 'object') constraints = { ...constraints, video: { ...constraints.video, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 7, max: 10 } } }
    const kind = constraints?.video ? 'camera' : 'microphone'
    note(`asks for the ${kind}`)
    if (ask === 'deny') throw new DOMException('refused by the test', 'NotAllowedError')
    // A person answers once; what the page asks for after that is granted at once.
    const wait = ask.startsWith('late:') ? Number(ask.slice(5)) - performance.now() : 0
    if (wait > 0) await new Promise((resolve) => { setTimeout(resolve, wait) })
    try {
      const stream = await getUserMedia.call(this, constraints)
      if (localStorage.getItem('__retry') === '1' && wait > 0) setTimeout(() => {
        for (const player of document.querySelectorAll<HTMLAudioElement>('#mnema-audio-sink audio')) {
          const before = player.paused
          player.play().then(() => note(`asked again without a click: plays (was paused: ${before})`), (error: unknown) => note(`asked again without a click: ${String(error)}`))
        }
      }, 6000)
      note(`has the ${kind}: ${stream.getTracks().map(track => `${track.label} ${JSON.stringify(track.getSettings())}`).join(', ')}`)
      return stream
    } catch (error) {
      note(`no ${kind}: ${String(error)}`)
      throw error
    }
  }
  if (localStorage.getItem('__screen') === 'real') return
  // Headless browsers have no screen to share: a drawing that changes, with a sound of its own.
  media.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 360
    const pen = canvas.getContext('2d') as CanvasRenderingContext2D
    let n = 0
    const draw = () => {
      pen.fillStyle = `hsl(${(n * 11) % 360} 60% 45%)`
      pen.fillRect(0, 0, 640, 360)
      pen.fillStyle = '#fff'
      pen.font = '28px sans-serif'
      for (let i = 0; i < 6; i++) pen.fillText(`screen ${n} line ${i}`, 30 + (n * 13 + i * 70) % 300, 45 + i * 50)
      n++
    }
    draw()
    const timer = setInterval(draw, 200)
    const stream = canvas.captureStream(5)
    const context = new AudioContext()
    const tone = context.createOscillator()
    const level = context.createGain()
    const out = context.createMediaStreamDestination()
    tone.frequency.value = 330
    level.gain.value = 0.3
    tone.connect(level).connect(out)
    tone.start()
    const sound = out.stream.getAudioTracks()[0] as MediaStreamTrack
    stream.addTrack(sound)
    const video = stream.getVideoTracks()[0] as MediaStreamTrack
    const stop = video.stop.bind(video)
    video.stop = () => { clearInterval(timer); void context.close(); stop() }
    return stream
  }
}

export function installProbe(): void {
  let connections: RTCPeerConnection[] = []
  let made = 0
  const Native = window.RTCPeerConnection
  if (!Native) return
  window.RTCPeerConnection = class extends Native {
    constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) {
      super(...args)
      made++
      // Closed ones are let go, so that this list does not keep memory the app has given back.
      connections = [...connections.filter(connection => connection.connectionState !== 'closed'), this]
    }
  }

  /** The server names the voice of a member by the member's id, the sound of a screen by 'screen:' and the id. */
  const described = new WeakMap<RTCPeerConnection, { sdp: string, names: Map<string, string> }>()
  const speakersOf = (connection: RTCPeerConnection) => {
    const sdp = connection.remoteDescription?.sdp ?? ''
    const known = described.get(connection)
    if (known && known.sdp === sdp) return known.names
    const names = new Map<string, string>()
    for (const section of sdp.split(/\r?\nm=/).slice(1)) {
      const mid = /\na=mid:(\S+)/.exec(section)?.[1]
      const stream = /\na=msid:(\S+)/.exec(section)?.[1]
      if (section.startsWith('audio') && mid && stream && /^(screen:)?[0-9a-f-]{36}$/.test(stream)) names.set(mid, stream)
    }
    described.set(connection, { sdp, names })
    return names
  }

  const small = document.createElement('canvas')
  small.width = 16
  small.height = 9
  const pen = small.getContext('2d', { willReadFrequently: true })
  const pictureOf = (video: Element | null): Picture | null => {
    if (!(video instanceof HTMLVideoElement)) return null
    const frames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0
    if (!video.videoWidth || !pen) return { w: 0, l: 0, v: 0, h: 0, f: frames }
    // What was drawn before must not stand in for a picture that is not there.
    pen.fillStyle = '#000'
    pen.fillRect(0, 0, 16, 9)
    pen.drawImage(video, 0, 0, 16, 9)
    const data = pen.getImageData(0, 0, 16, 9).data
    let sum = 0
    let squares = 0
    let hash = 7
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i] as number, data[i + 1] as number, data[i + 2] as number]
      const y = 0.3 * r + 0.6 * g + 0.1 * b
      sum += y
      squares += y * y
      hash = (hash * 31 + (r << 16) + (g << 8) + b) | 0
    }
    const mean = sum / 144
    return { w: video.videoWidth, l: Math.round(mean), v: Math.round(Math.sqrt(Math.max(0, squares / 144 - mean * mean))), h: hash, f: frames }
  }

  const state = (): AppState | undefined => {
    const root = document.getElementById('app') as (HTMLElement & { __vue_app__?: { config: { globalProperties: { $pinia?: { state: { value: AppState } } } } } }) | null
    return root?.__vue_app__?.config.globalProperties.$pinia?.state.value
  }

  const sound = async (look: Look, connection: RTCPeerConnection, index: number) => {
    const names = speakersOf(connection)
    const midOf = new Map(connection.getTransceivers().map(line => [line.receiver.track.id, line.mid]))
    // Firefox may never answer for a connection that is closed meanwhile.
    const stats = await Promise.race([connection.getStats(), new Promise<null>((resolve) => { setTimeout(() => resolve(null), 1500) })])
    const codecs = new Map<string, string>()
    stats?.forEach((stat: Record<string, unknown>) => { if (stat['type'] === 'codec') codecs.set(String(stat['id']), String(stat['mimeType'])) })
    stats?.forEach((stat: Record<string, unknown>) => {
      if (stat['type'] === 'inbound-rtp' && stat['kind'] === 'video') look.videos.push({ codec: codecs.get(String(stat['codecId'])) ?? '', frames: Number(stat['framesDecoded'] ?? 0), width: Number(stat['frameWidth'] ?? 0) })
      if (stat['kind'] !== 'audio') return
      if (stat['type'] === 'media-source') look.mic = (look.mic ?? 0) + Number(stat['totalAudioEnergy'] ?? 0)
      if (stat['type'] !== 'inbound-rtp') return
      const speaker = names.get(String(stat['mid'] ?? midOf.get(String(stat['trackIdentifier']))))
      if (!speaker) return
      const played = Number(stat['totalSamplesReceived'] ?? 0)
      ;(look.lines[speaker] ??= []).push({
        k: `${made - index}/${String(stat['id'])}/${String(stat['ssrc'])}`,
        e: Math.round(Number(stat['totalAudioEnergy'] ?? 0) * 1e6) / 1e6, s: played - Number(stat['concealedSamples'] ?? 0), pl: played, pk: Number(stat['packetsReceived'] ?? 0),
      })
    })
  }

  const read = async (): Promise<Look | null> => {
    const all = state()
    const voice = all?.voice
    if (!voice) return null
    const talk = voice.currentChannelId ?? null
    const media = Object.entries(voice.mediaState ?? {}).filter(([, now]) => !now.channel_id || now.channel_id === talk)
    const open = connections.filter(connection => connection.connectionState !== 'closed')
    const players = [...document.querySelectorAll<HTMLAudioElement>('#mnema-audio-sink audio')]
    const nameOf = (player: HTMLAudioElement) => `${player.dataset['source'] === 'screen' ? 'screen:' : ''}${player.dataset['userId'] ?? ''}`
    const look: Look = {
      t: Date.now(), load: Math.round(performance.timeOrigin), me: all.auth?.user?.id ?? null, sock: all.socket?.isConnected === true, talk,
      conn: open.map(connection => connection.connectionState), made, blocked: voice.audioBlocked === true,
      muted: voice.isMuted === true, cam: voice.isCameraOn === true, share: voice.isScreenSharing === true,
      epoch: voice.mediaVerification?.epoch ?? null, code: (voice.mediaVerification?.code ?? '').slice(0, 8), holders: voice.mediaVerification?.members.length ?? 0,
      listed: Object.keys((talk && voice.channelUsers?.[talk]) || {}),
      cams: media.filter(([, now]) => now.camera).map(([id]) => id), screens: media.filter(([, now]) => now.screen).map(([id]) => id),
      seen: [], capped: Object.keys(voice.cappedCameras ?? {}), unreadable: Object.keys(voice.unreadableSince ?? {}),
      lines: {}, mic: null, tiles: {}, stage: null,
      still: players.filter(player => player.paused || player.muted || player.volume === 0).map(nameOf),
      played: Object.fromEntries(players.map(player => [nameOf(player), Math.round(player.currentTime * 100) / 100])),
      hidden: document.visibilityState === 'hidden', focus: document.hasFocus(), linked: voice.mediaLinked === true,
      contexts: (window.__contexts ?? []).filter(context => context.state !== 'closed').map(context => context.state), videos: [], notes: [],
      players: players.length, toasts: (all.toast?.toasts ?? []).map(toast => String(toast.text ?? '').slice(0, 120)),
    }
    for (const tile of document.querySelectorAll<HTMLElement>('[data-participant-tile]')) {
      const id = tile.dataset['userId'] ?? ''
      look.tiles[id] = pictureOf(tile.querySelector('video'))
      const [box, frame] = [tile.getBoundingClientRect(), tile.closest('[data-testid="talk-strip"], [data-testid="talk-grid"]')?.getBoundingClientRect()]
      if (box.width > 0 && (!frame || (box.right > frame.left + 4 && box.left < frame.right - 4 && box.bottom > frame.top + 4 && box.top < frame.bottom - 4))) look.seen.push(id)
    }
    const stage = document.querySelector<HTMLElement>('[data-testid="stage"]')
    if (stage) look.stage = { source: stage.dataset['stageSource'] ?? '', picture: pictureOf(stage.querySelector('video')) }
    for (const [index, connection] of open.entries()) await sound(look, connection, open.length - index)
    return look
  }

  let busy = false
  const report = async () => {
    // One reading at a time: a page that is slow is not asked again before it answered.
    if (busy) return
    busy = true
    try {
      const look = await read()
      const notes = window.__notes?.splice(0) ?? []
      if (look || notes.length) await fetch('/__look', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ who: localStorage.getItem('__who'), t: Date.now(), ...look, notes }) })
    } catch { /* the server is away; the next reading tells */ }
    busy = false
  }
  setInterval(() => void report(), 500)
}

/** The plain page: what this browser can do, and whether it plays sound that no click asked for. No app, no click. */
export async function plainPage(): Promise<void> {
  const facts: Record<string, unknown> = { agent: navigator.userAgent, secure: window.isSecureContext, transform: typeof RTCRtpScriptTransform, language: navigator.language, hidden: document.visibilityState }
  const tell = (name: string, value: unknown) => { facts[name] = value }
  facts['ed25519'] = await crypto.subtle?.generateKey('Ed25519', false, ['sign', 'verify']).then(() => true, String)
  facts['video codecs out'] = RTCRtpSender.getCapabilities('video')?.codecs.map(codec => codec.mimeType).filter((name, i, all) => all.indexOf(name) === i)
  facts['video codecs in'] = RTCRtpReceiver.getCapabilities('video')?.codecs.map(codec => codec.mimeType).filter((name, i, all) => all.indexOf(name) === i)
  // Whether reading back a picture is exact: a browser that adds noise would make a still picture look alive.
  const canvas = document.createElement('canvas')
  canvas.width = 16
  canvas.height = 9
  const pen = canvas.getContext('2d') as CanvasRenderingContext2D
  const read = () => { pen.fillStyle = '#456'; pen.fillRect(0, 0, 16, 9); return String(pen.getImageData(0, 0, 16, 9).data) }
  facts['picture exact'] = read() === read()
  // The same kind of player the app uses: a stream, no click.
  const context = new AudioContext()
  const tone = context.createOscillator()
  const target = context.createMediaStreamDestination()
  tone.connect(target)
  tone.start()
  const attempt = async (name: string, stream: MediaStream) => {
    const player = new Audio()
    player.srcObject = stream
    const result = await Promise.race([player.play().then(() => 'plays', error => String((error as Error).name)), new Promise((resolve) => { setTimeout(() => resolve('no answer'), 3000) })])
    await new Promise((resolve) => { setTimeout(resolve, 1000) })
    tell(name, `${String(result)}, paused ${player.paused}, played ${player.currentTime.toFixed(2)} s, context ${context.state}`)
    player.pause()
  }
  const [a, b] = [new RTCPeerConnection(), new RTCPeerConnection()]
  a.onicecandidate = event => void b.addIceCandidate(event.candidate ?? undefined).catch(() => undefined)
  b.onicecandidate = event => void a.addIceCandidate(event.candidate ?? undefined).catch(() => undefined)
  const arrived = new Promise<MediaStream>((resolve) => { b.ontrack = event => resolve(event.streams[0] ?? new MediaStream([event.track])) })
  a.addTrack(target.stream.getAudioTracks()[0] as MediaStreamTrack, target.stream)
  await a.setLocalDescription()
  await b.setRemoteDescription(a.localDescription as RTCSessionDescription)
  await b.setLocalDescription()
  await a.setRemoteDescription(b.localDescription as RTCSessionDescription)
  const remote = await arrived
  await attempt('sound without a click', remote)
  const send = () => fetch('/__facts', { method: 'POST', body: JSON.stringify({ who: localStorage.getItem('__who'), ...facts }) })
  // A Safari nobody steers: the page signs in and goes to the app by itself, and there into the Talk (installAuto).
  const enter = new URL(location.href).searchParams.get('enter')
  if (enter) {
    localStorage.setItem('__auto', '1')
    facts['sign in'] = (await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: atob(enter) })).status
    await send()
    location.replace('/')
    return
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    facts['microphone'] = JSON.stringify(stream.getAudioTracks()[0]?.getSettings())
    await attempt('sound without a click, microphone open', remote)
    stream.getTracks().forEach(track => track.stop())
    await new Promise((resolve) => { setTimeout(resolve, 1000) })
    await attempt('sound without a click, microphone closed again', remote)
  } catch (error) { facts['microphone'] = String(error) }
  a.close()
  b.close()
  void context.close()
  await send()
}

/** Without a driver: enters the Talk once by a click that is none (no person made it), and loads the page again after a while. */
export function installAuto(): void {
  if (localStorage.getItem('__auto') !== '1') return
  const loads = Number(sessionStorage.getItem('__loads') ?? 0) + 1
  sessionStorage.setItem('__loads', String(loads))
  if (loads > 1) return
  const timer = setInterval(() => {
    const channel = [...document.querySelectorAll<HTMLElement>('[data-channel-type="voice"]')].find(each => each.textContent?.includes('Safari call'))
    if (!channel) return
    clearInterval(timer)
    channel.click()
    setTimeout(() => location.reload(), 45_000)
  }, 500)
}

/**
 * The laboratory: which way of playing a new voice starts while the page is in the background, with the microphone open or
 * (`?listen`) without. No app. Known from the first round: a new player waits for the front, one that plays takes a new stream.
 */
export async function labPage(): Promise<void> {
  const listen = new URL(location.href).searchParams.has('listen')
  const facts: Record<string, unknown> = {}
  const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })
  const send = (who: string, more: object) => fetch('/__facts', { method: 'POST', body: JSON.stringify({ who: `lab ${who}${listen ? ' listen' : ''}`, ...more }) })
  const loaded = () => { const element = new Audio(); element.load(); return element }
  const early = [loaded(), loaded()]
  if (!listen) await Promise.race([navigator.mediaDevices.getUserMedia({ audio: true }), wait(30_000)])
  const source = new AudioContext()
  await Promise.race([source.resume(), wait(1000)])
  const voice = async (): Promise<{ stream: MediaStream, end: () => void }> => {
    const tone = source.createOscillator()
    const target = source.createMediaStreamDestination()
    tone.connect(target)
    tone.start()
    const [a, b] = [new RTCPeerConnection(), new RTCPeerConnection()]
    a.onicecandidate = event => void b.addIceCandidate(event.candidate ?? undefined).catch(() => undefined)
    b.onicecandidate = event => void a.addIceCandidate(event.candidate ?? undefined).catch(() => undefined)
    const arrived = new Promise<MediaStreamTrack>((resolve) => { b.ontrack = event => resolve(event.track) })
    a.addTrack(target.stream.getAudioTracks()[0] as MediaStreamTrack, target.stream)
    await a.setLocalDescription()
    await b.setRemoteDescription(a.localDescription as RTCSessionDescription)
    await b.setLocalDescription()
    await a.setRemoteDescription(b.localDescription as RTCSessionDescription)
    return { stream: new MediaStream([await arrived]), end: () => { a.close(); b.close() } }
  }
  const primed: Record<string, string> = {}
  const play = (name: string, element: HTMLAudioElement, book: Record<string, string>) => {
    book[name] = 'pending'
    element.play().then(() => { book[name] = 'plays' }, (error: unknown) => { book[name] = String((error as Error).name) })
  }
  const make = (stream: MediaStream | null) => Object.assign(new Audio(), { srcObject: stream })
  // As the app keeps its players: in the document, but not displayed.
  const sink = document.body.appendChild(document.createElement('div'))
  sink.style.display = 'none'
  const before = await voice()
  const used = Array.from({ length: 3 }, () => make(before.stream))
  for (const [i, element] of used.entries()) {
    element.autoplay = true
    sink.append(element)
    play(`used ${i + 1}`, element, primed)
  }
  const ready: Record<string, HTMLAudioElement[]> = {
    'only created': [new Audio(), new Audio()],
    'loaded before the microphone was open': early,
    'loaded': Array.from({ length: 8 }, loaded),
    'played with an empty stream': [make(new MediaStream()), make(new MediaStream())],
    'played without a stream': [new Audio(), new Audio()],
  }
  for (const element of [...ready['played with an empty stream'] ?? [], ...ready['played without a stream'] ?? []]) element.play().catch(() => undefined)
  const idle = new AudioContext()
  void idle.resume()
  await wait(1500)
  facts['primed in front'] = { ...primed, 'idle context': idle.state, 'source context': source.state }
  await send('front', facts)
  for (let i = 0; i < 150 && document.visibilityState === 'visible'; i++) await wait(300)
  await wait(2000)
  // The connection ends, as at a restart of the server; the new voices come six seconds later.
  before.end()
  for (const element of used) {
    element.pause()
    element.srcObject = null
    element.remove()
  }
  await wait(6000)
  const promises: Record<string, string> = {}
  const watched: Record<string, () => number> = {}
  const begin = async (name: string, element: HTMLAudioElement) => {
    element.srcObject = (await voice()).stream
    element.autoplay = true
    element.volume = 1
    const from = element.currentTime
    watched[name] = () => Math.round((element.currentTime - from) * 100) / 100
    play(name, element, promises)
    sink.append(element)
  }
  await begin('new player', new Audio())
  // Made ready only now: just before the voice, some time before it, and by a second attempt.
  for (let i = 1; i <= 3; i++) await begin(`new player, loaded in the background ${i}`, loaded())
  const older = [loaded(), loaded()]
  await wait(1500)
  for (const [i, element] of older.entries()) await begin(`loaded in the background 1.5 s before ${i + 1}`, element)
  const emptyFirst = make(new MediaStream())
  emptyFirst.play().catch(() => undefined)
  await wait(500)
  await begin('played with an empty stream in the background', emptyFirst)
  const second = new Audio()
  await begin('new player, loaded after its stream', second)
  second.load()
  play('new player, loaded after its stream', second, promises)
  for (const [i, element] of used.entries()) await begin(`used before ${i + 1}`, element)
  for (const [name, elements] of Object.entries(ready)) for (const [i, element] of elements.entries()) await begin(`${name} ${i + 1}`, element)
  const meter = idle.createAnalyser()
  idle.createMediaStreamSource((await voice()).stream).connect(meter)
  meter.connect(idle.destination)
  await wait(6000)
  const data = new Float32Array(meter.fftSize)
  meter.getFloatTimeDomainData(data)
  await send('hidden', { ...facts, visible: document.visibilityState, 'six seconds later, in the background': Object.fromEntries(Object.entries(watched).map(([name, played]) => [name, `${promises[name]} ${played()} s`])), 'idle context': `${idle.state} level ${Math.max(...data).toFixed(2)}` })
}
