// The rule of the repaired worker in a real browser: held until the first frame. The worker collects garbage every 50 ms for as long as it runs.
// Counts lines that never start, lines that stop later, and what is still held after each closed connection.
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
const playwright = createRequire(import.meta.url)(process.argv[2])
const name = process.argv[3] ?? 'chromium'
const worker = `const held = new Map(); let made = 0
onrtctransform = (event) => {
  const transformer = event.transformer, port = transformer.options.port, line = { n: made++ }
  held.set(line, transformer)
  port.onmessage = () => { line.n }
  transformer.readable.pipeThrough(new TransformStream({ transform(frame, out) { held.delete(line); out.enqueue(frame) } })).pipeTo(transformer.writable).catch(() => {})
}
onmessage = () => postMessage({ made, held: held.size })
if (globalThis.gc) setInterval(() => gc(), 50)`
const server = createServer((q, r) => { r.setHeader('content-type', q.url === '/w.js' ? 'text/javascript' : 'text/html'); r.end(q.url === '/w.js' ? worker : '<!doctype html>') }).listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))
const browser = await playwright[name].launch({ args: ['--mute-audio', '--js-flags=--expose-gc', '--autoplay-policy=no-user-gesture-required'] })
const page = await browser.newPage()
await page.goto(`http://localhost:${server.address().port}/`)
console.log(name, browser.version(), JSON.stringify(await page.evaluate(async () => {
  const worker = new Worker('/w.js'), ask = () => new Promise((resolve) => { worker.onmessage = event => resolve(event.data); worker.postMessage(0) })
  const context = new AudioContext(), out = context.createMediaStreamDestination(), tone = context.createOscillator()
  const total = { lines: 0, neverStarted: 0, stoppedLater: 0, heldAfterClose: [] }, wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  tone.connect(out); tone.start()
  for (let round = 0; round < 10; round++) {
    const [a, b] = [new RTCPeerConnection(), new RTCPeerConnection()], players = []
    a.onicecandidate = e => b.addIceCandidate(e.candidate); b.onicecandidate = e => a.addIceCandidate(e.candidate)
    for (let i = 0; i < 5; i++) a.addTrack(out.stream.getAudioTracks()[0].clone(), new MediaStream())
    a.addTransceiver('video', { direction: 'recvonly' })
    const arm = (line) => { const { port2 } = new MessageChannel(); line.transform = new RTCRtpScriptTransform(worker, { port: port2 }, [port2]) }
    b.ontrack = (e) => { arm(e.receiver); const player = new Audio(); player.srcObject = new MediaStream([e.track]); player.play().catch(() => {}); players.push(player) }
    await a.setLocalDescription(); await b.setRemoteDescription(a.localDescription)
    const camera = b.getTransceivers().at(-1); camera.direction = 'sendrecv'; arm(camera.sender)
    const end = performance.now() + 60; while (performance.now() < end) { /* a busy page */ }
    await b.setLocalDescription(); await a.setRemoteDescription(b.localDescription)
    const samples = async () => [...(await b.getStats()).values()].filter(s => s.type === 'inbound-rtp').map(s => (s.totalSamplesReceived ?? 0) - (s.concealedSamples ?? 0))
    await wait(2500); const early = await samples(); await wait(2500); const late = await samples()
    total.lines += late.length; total.neverStarted += early.filter(n => !n).length; total.stoppedLater += late.filter((n, i) => early[i] && n - early[i] < 60000).length
    for (const player of players) player.srcObject = null
    a.close(); b.close(); await wait(200); total.heldAfterClose.push((await ask()).held)
  }
  return total
})))
await browser.close(); server.close()
