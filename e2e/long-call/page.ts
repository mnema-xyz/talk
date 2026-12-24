// What runs inside every member's page: test devices, and a probe that only looks. The probe never clicks or changes
// anything in the app. Playwright sends the source of these functions, so they use nothing outside themselves.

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
  players: number
  toasts: string[]
}

declare global { interface Window { __long?: { read(): Promise<Look | null> } } }

interface AppState {
  auth?: { user?: { id?: string } | null }
  socket?: { isConnected?: boolean }
  toast?: { toasts?: { text?: string }[] }
  voice?: {
    currentChannelId?: string | null
    audioBlocked?: boolean, isMuted?: boolean, isCameraOn?: boolean, isScreenSharing?: boolean
    channelUsers?: Record<string, Record<string, unknown>>
    mediaState?: Record<string, { channel_id?: string, camera?: boolean, screen?: boolean }>
    cappedCameras?: Record<string, true>, unreadableSince?: Record<string, number>
    mediaVerification?: { epoch: number, code: string, members: string[] } | null
  }
}

/** Test devices and settings of a member, before the app's own scripts. */
export function installDevices(options: { firefox: boolean }): void {
  try {
    // The AI noise filter and the echo canceller cost much processor time per member and would work on a test sound.
    localStorage.setItem('mnema_noise', 'off')
    localStorage.setItem('mnema_echo', 'false')
    // Firefox's test microphone is a steady tone, which the encoder may take for silence.
    if (options.firefox) localStorage.setItem('mnema_dtx', 'false')
  } catch { return }
  // Playwright's Firefox comes without the module that opens H.264, which Chromium would send a screen in: everybody uses VP8.
  if (window.RTCRtpSender?.getCapabilities) {
    const able = window.RTCRtpSender.getCapabilities.bind(window.RTCRtpSender)
    window.RTCRtpSender.getCapabilities = (kind) => {
      const all = able(kind)
      return all && { ...all, codecs: all.codecs.filter(codec => !/h264/i.test(codec.mimeType)) }
    }
  }
  const media = window.MediaDevices?.prototype
  if (!media) return
  // A small camera: eight members share one machine.
  const ask = media.getUserMedia
  media.getUserMedia = function (constraints) {
    if (constraints && typeof constraints.video === 'object') constraints = { ...constraints, video: { ...constraints.video, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 7, max: 10 } } }
    return ask.call(this, constraints)
  }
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
  if (window.__long) return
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
    stats?.forEach((stat: Record<string, unknown>) => {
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
    const look: Look = {
      t: Date.now(), load: Math.round(performance.timeOrigin), me: all.auth?.user?.id ?? null, sock: all.socket?.isConnected === true, talk,
      conn: open.map(connection => connection.connectionState), made, blocked: voice.audioBlocked === true,
      muted: voice.isMuted === true, cam: voice.isCameraOn === true, share: voice.isScreenSharing === true,
      epoch: voice.mediaVerification?.epoch ?? null, code: (voice.mediaVerification?.code ?? '').slice(0, 8), holders: voice.mediaVerification?.members.length ?? 0,
      listed: Object.keys((talk && voice.channelUsers?.[talk]) || {}),
      cams: media.filter(([, now]) => now.camera).map(([id]) => id), screens: media.filter(([, now]) => now.screen).map(([id]) => id),
      seen: [], capped: Object.keys(voice.cappedCameras ?? {}), unreadable: Object.keys(voice.unreadableSince ?? {}),
      lines: {}, mic: null, tiles: {}, stage: null,
      still: players.filter(player => player.paused || player.muted || player.volume === 0).map(player => `${player.dataset['source'] === 'screen' ? 'screen:' : ''}${player.dataset['userId'] ?? ''}`),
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
  window.__long = { read }
}
