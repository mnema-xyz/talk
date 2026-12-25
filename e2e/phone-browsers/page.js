// What a page can find out about the browser it sits in, and what happens to its sound. It reports to the server that served
// it; nobody asks it anything from outside. `?as=` is the name of the case.
const as = new URLSearchParams(location.search).get('as') ?? 'nobody'
const show = (text) => { document.getElementById('state').textContent = text }
document.getElementById('as').textContent = as
const say = (kind, data = {}) => {
  const line = JSON.stringify({ as, kind, at: Math.round(performance.now()), visible: document.visibilityState, ...data })
  if (!navigator.sendBeacon?.('/say', line)) fetch('/say', { method: 'POST', body: line, keepalive: true }).catch(() => undefined)
}
const text = (error) => `${error?.name ?? ''} ${error?.message ?? error}`.trim()
window.addEventListener('error', event => say('page error', { text: event.message }))
window.addEventListener('unhandledrejection', event => say('page error', { text: text(event.reason) }))
for (const [target, name] of [[document, 'visibilitychange'], [window, 'pagehide'], [window, 'pageshow'], [document, 'freeze'], [document, 'resume'], [window, 'blur'], [window, 'focus']]) target.addEventListener(name, () => say('event', { name }))

async function facts() {
  const asked = async (name) => navigator.permissions?.query ? navigator.permissions.query({ name }).then(answer => answer.state, text) : 'no way to ask'
  return {
    agent: navigator.userAgent, secure: isSecureContext, devices: typeof navigator.mediaDevices, getUserMedia: typeof navigator.mediaDevices?.getUserMedia,
    microphone: await asked('microphone'), inputs: await navigator.mediaDevices?.enumerateDevices?.().then(list => list.map(device => device.kind).join(' '), text) ?? 'none',
    connection: typeof RTCPeerConnection, transform: typeof RTCRtpScriptTransform, ed25519: await crypto.subtle?.generateKey('Ed25519', false, ['sign', 'verify']).then(() => true, text),
    audioSession: navigator.audioSession?.type ?? 'none', share: typeof navigator.share, clipboard: typeof navigator.clipboard?.writeText, bridge: Object.keys(window.webkit?.messageHandlers ?? {}).length,
    standalone: navigator.standalone ?? null, display: ['browser', 'standalone', 'minimal-ui', 'fullscreen'].find(mode => matchMedia(`(display-mode: ${mode})`).matches) ?? '', referrer: document.referrer, size: `${innerWidth}x${innerHeight} of ${screen.width}x${screen.height}`,
  }
}
facts().then(found => say('loaded', found), error => say('loaded', { text: text(error) }))

let mic = null
let context = null
let meter = null
const players = {}
const loops = {}

/** Sends a track through a connection inside the page, as a call would, and plays what arrives. */
async function loop(name, stream) {
  const [a, b] = [new RTCPeerConnection(), new RTCPeerConnection()]
  a.onicecandidate = event => b.addIceCandidate(event.candidate).catch(() => undefined)
  b.onicecandidate = event => a.addIceCandidate(event.candidate).catch(() => undefined)
  b.ontrack = (event) => {
    const player = players[name] = new Audio()
    player.srcObject = new MediaStream([event.track])
    // The own voice is not played, only counted: it would be heard again by the microphone.
    if (name === 'microphone') player.volume = 0.01
    player.play().then(() => say('plays', { name }), error => say('does not play', { name, text: text(error) }))
  }
  a.addTrack(stream.getAudioTracks()[0], stream)
  await a.setLocalDescription()
  await b.setRemoteDescription(a.localDescription)
  await b.setLocalDescription()
  await a.setRemoteDescription(b.localDescription)
  loops[name] = b
}

async function energy(connection) {
  let sum = null
  ;(await connection.getStats()).forEach((stat) => { if (stat.type === 'inbound-rtp') sum = Math.round((stat.totalAudioEnergy ?? 0) * 1e5) / 1e5 })
  return sum
}

/** How loud the microphone is now, and at which pitch most. */
function level() {
  if (!meter) return {}
  const wave = new Float32Array(meter.fftSize)
  meter.getFloatTimeDomainData(wave)
  const spectrum = new Float32Array(meter.frequencyBinCount)
  meter.getFloatFrequencyData(spectrum)
  const top = spectrum.indexOf(Math.max(...spectrum))
  return { level: Math.round(Math.max(...wave.map(Math.abs)) * 1e4) / 1e4, pitch: Math.round(top * context.sampleRate / meter.fftSize) }
}

setInterval(async () => {
  if (!context) return
  const track = mic?.getAudioTracks()[0]
  const sent = {}
  for (const [name, connection] of Object.entries(loops)) sent[name] = await energy(connection).catch(() => null)
  say('now', { ...level(), track: track ? `${track.readyState}${track.muted ? ' muted' : ''}` : 'none', arrived: sent, played: Object.fromEntries(Object.entries(players).map(([name, player]) => [name, `${player.currentTime.toFixed(1)}${player.paused ? ' paused' : ''}`])), context: context.state, session: navigator.audioSession?.type })
}, 1000)

document.getElementById('start').onclick = async () => {
  const from = performance.now()
  say('tap', { activation: navigator.userActivation?.isActive })
  show('Waiting for the microphone')
  context = new AudioContext()
  // A sound of its own, so that something can be played also where there is no microphone.
  const tone = context.createOscillator()
  const quiet = context.createGain()
  const out = context.createMediaStreamDestination()
  tone.frequency.value = 440
  quiet.gain.value = 0.3
  tone.connect(quiet).connect(out)
  tone.start()
  loop('tone', out.stream).catch(error => say('no connection', { text: text(error) }))
  if (!navigator.mediaDevices?.getUserMedia) {
    say('microphone', { result: 'no way to ask for it', ms: 0 })
    show('No microphone in this window')
    return
  }
  try {
    mic = await navigator.mediaDevices.getUserMedia({ audio: true })
    const track = mic.getAudioTracks()[0]
    say('microphone', { result: 'open', ms: Math.round(performance.now() - from), label: track.label, settings: track.getSettings() })
    for (const name of ['mute', 'unmute', 'ended']) track.addEventListener(name, () => say('track', { name }))
    show('Microphone open')
    meter = context.createAnalyser()
    context.createMediaStreamSource(mic).connect(meter)
    await loop('microphone', mic)
  } catch (error) {
    say('microphone', { result: text(error), ms: Math.round(performance.now() - from), permission: await navigator.permissions?.query({ name: 'microphone' }).then(answer => answer.state, text) })
    show(`No microphone: ${error.name}`)
  }
}
document.getElementById('again').onclick = () => location.reload()

// Ways out of this window into the person's own browser. The page that opens reports itself under a name of its own.
const target = (n) => `${location.host}${location.pathname}?as=${encodeURIComponent(`${as} way ${n}`)}`
const android = /Android/.test(navigator.userAgent)
const ways = android ? {
  1: `intent://${target(1)}#Intent;scheme=http;package=com.android.chrome;end`,
  2: `intent://${target(2)}#Intent;scheme=http;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end`,
  3: `googlechrome://navigate?url=${encodeURIComponent(`http://${target(3)}`)}`,
} : {
  1: `x-safari-http://${target(1)}`,
  // A page over https, so that Safari can really open it.
  2: 'x-safari-https://example.com/',
  3: `googlechrome://${target(3)}`,
}
const place = document.getElementById('ways')
const link = (n, href, more = {}) => place.append(Object.assign(document.createElement('a'), { textContent: `Way ${n}`, href, ...more }))
const button = (n, onclick) => place.append(Object.assign(document.createElement('button'), { textContent: `Way ${n}`, onclick }))
for (const [n, href] of Object.entries(ways)) link(n, href)
link(4, `http://${target(4)}`, { target: '_blank' })
button(5, () => { const opened = window.open(`http://${target(5)}`, '_blank'); say('way 5', { opened: opened !== null }) })
button(6, () => { if (!navigator.share) return say('way 6', { result: 'cannot share' }); navigator.share({ url: location.href }).then(() => say('way 6', { result: 'shared' }), error => say('way 6', { result: text(error) })) })
button(7, () => { if (!navigator.clipboard) return say('way 7', { result: 'no clipboard' }); navigator.clipboard.writeText(location.href).then(() => say('way 7', { result: 'copied' }), error => say('way 7', { result: text(error) })) })
place.addEventListener('click', event => say('way', { which: event.target.textContent }))
