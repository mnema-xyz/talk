// Two connections in one page, no server. `lines` audio lines are armed with RTCRtpScriptTransform in one shared worker, as the app does.
// Counts the lines that receive packets and play no sample. usage: node gc.mjs <playwright-core dir> <hold 0|1> <gc: none|forced|natural> <busy ms> <rounds> [chromium|firefox]
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
const [dir, hold, gc, busy, rounds, name = 'chromium'] = process.argv.slice(2)
const playwright = createRequire(import.meta.url)(dir)
const worker = `
const held = new Set()
onrtctransform = (event) => {
  const transformer = event.transformer
  const port = transformer.options.port
  port.onmessage = () => {}
  transformer.readable.pipeThrough(new TransformStream({ transform(frame, out) { out.enqueue(frame) } })).pipeTo(transformer.writable).catch(() => {})
  ${hold === '1' ? 'held.add(transformer)' : ''}
  ${gc === 'forced' ? 'setTimeout(() => globalThis.gc(), 0); setTimeout(() => globalThis.gc(), 5)' : ''}
}
${gc === 'natural' ? 'setInterval(() => { let a = []; for (let i = 0; i < 40; i++) a.push(new Uint8Array(200000), {i}, [i]) }, 5)' : ''}`
const server = createServer((request, response) => {
  response.setHeader('content-type', request.url === '/w.js' ? 'text/javascript' : 'text/html')
  response.end(request.url === '/w.js' ? worker : '<!doctype html><title>x</title>')
}).listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))
const browser = await playwright[name].launch(name === 'chromium' ? { args: ['--mute-audio', '--js-flags=--expose-gc', '--autoplay-policy=no-user-gesture-required'] } : { firefoxUserPrefs: { 'media.volume_scale': '0.0', 'media.autoplay.default': 0, 'media.peerconnection.ice.loopback': true, 'media.peerconnection.ice.obfuscate_host_addresses': false } })
const page = await browser.newPage()
page.on('pageerror', error => console.log('page error', error.message))
await page.goto(`http://localhost:${server.address().port}/`)
const result = await page.evaluate(async ({ busy, rounds }) => {
  const worker = new Worker('/w.js')
  const context = new AudioContext()
  const tone = context.createOscillator()
  const out = context.createMediaStreamDestination()
  tone.connect(out)
  tone.start()
  const total = { lines: 0, dead: 0, deadRounds: 0 }
  for (let round = 0; round < rounds; round++) {
    const [sfu, member] = [new RTCPeerConnection(), new RTCPeerConnection()]
    sfu.onicecandidate = event => member.addIceCandidate(event.candidate)
    member.onicecandidate = event => sfu.addIceCandidate(event.candidate)
    for (let i = 0; i < 5; i++) sfu.addTrack(out.stream.getAudioTracks()[0].clone(), new MediaStream())
    const players = []
    member.ontrack = (event) => {
      const { port2 } = new MessageChannel()
      event.receiver.transform = new RTCRtpScriptTransform(worker, { port: port2 }, [port2])
      const player = new Audio()
      player.srcObject = new MediaStream([event.track])
      player.play().catch(() => {})
      players.push(player)
    }
    await sfu.setLocalDescription()
    await member.setRemoteDescription(sfu.localDescription)
    const end = performance.now() + busy
    while (performance.now() < end) { /* a page that has other things to do */ }
    await member.setLocalDescription()
    await sfu.setRemoteDescription(member.localDescription)
    let lines = []
    for (let i = 0; i < 40; i++) {
      await new Promise(resolve => setTimeout(resolve, 100))
      lines = [...(await member.getStats()).values()].filter(stat => stat.type === 'inbound-rtp')
      if (lines.length === 5 && lines.every(line => line.packetsReceived > 60)) break
    }
    const dead = lines.filter(line => line.packetsReceived > 40 && !line.totalSamplesReceived).length
    total.lines += lines.length
    total.dead += dead
    total.deadRounds += dead > 0
    for (const player of players) player.srcObject = null
    sfu.close()
    member.close()
  }
  return total
}, { busy: Number(busy), rounds: Number(rounds) })
console.log(`${name} ${browser.version()} hold=${hold} gc=${gc} busy=${busy}ms`, JSON.stringify(result))
await browser.close()
server.close()
