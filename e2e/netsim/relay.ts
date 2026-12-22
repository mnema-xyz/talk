// A small userspace UDP relay with controllable loss, burst loss, delay,
// jitter and a rate limit, for putting one browser behind a bad link without
// touching the machine's network (no pf, no dummynet). Loopback only.
//
//   node relay.ts             prints {"client":<port>,"server":<port>,"ctl":<port>} on stdout
//   POST /set {"loss":0.02,"rateKbps":800,"delayMs":30,"jitterMs":20,"queueMs":200,
//              "burstEveryMs":10000,"burstMs":400,"serverPort":50000,"upLoss":0}   (all optional)
//   GET  /state             counters and the current settings
//
// The browser is pointed at the "client" port instead of the server's UDP port
// and the server at the "server" port instead of the browser's (the spec
// rewrites the ICE candidates). Only the server-to-browser direction (media)
// is impaired by loss, burst and rate; the browser-to-server direction (RTCP
// feedback, transport-cc) only gets upLoss and the delay.
import dgram from 'node:dgram'
import http from 'node:http'

interface Settings {
  loss: number
  upLoss: number
  delayMs: number
  jitterMs: number
  rateKbps: number
  queueMs: number
  burstEveryMs: number
  burstMs: number
  serverPort: number
}
type SettingName = keyof Settings
interface Peer { address: string, port: number }

const cfg: Settings = { loss: 0, upLoss: 0, delayMs: 20, jitterMs: 0, rateKbps: 0, queueMs: 200, burstEveryMs: 0, burstMs: 0, serverPort: 0 }
// What POST /set may set, with the largest value each takes. Numbers are parsed
// once, here, and clamped: a timer is never started with a duration the caller
// chose without a bound, and anything that is not a finite number is refused.
const LIMITS: Readonly<Settings> = {
  loss: 1, upLoss: 1, delayMs: 2000, jitterMs: 2000, rateKbps: 1_000_000, queueMs: 5000,
  burstEveryMs: 600_000, burstMs: 600_000, serverPort: 65535
}
const MAX_BODY = 4096

function isSettingName(key: string): key is SettingName {
  return Object.hasOwn(LIMITS, key)
}

/** The validated settings in `input`, or throws an Error with the reason. */
function parseSettings(input: unknown): Partial<Settings> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('the body must be a JSON object')
  const out: Partial<Settings> = {}
  for (const [key, value] of Object.entries(input)) {
    if (!isSettingName(key)) throw new Error(`unknown setting: ${key}`)
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${key} must be a finite number`)
    const clamped = Math.min(Math.max(value, 0), LIMITS[key])
    out[key] = key === 'serverPort' ? Math.trunc(clamped) : clamped
  }
  return out
}

const stat = { down: 0, downBytes: 0, dropLoss: 0, dropQueue: 0, dropBurst: 0, up: 0 }
let client: Peer | null = null
let busyUntil = 0
const t0 = Date.now()

const toClient = dgram.createSocket('udp4') // faces the browser
const toServer = dgram.createSocket('udp4') // faces the SFU

toClient.on('message', (msg, rinfo) => {
  client = { address: rinfo.address, port: rinfo.port }
  stat.up++
  if (!cfg.serverPort || Math.random() < cfg.upLoss) return
  setTimeout(() => toServer.send(msg, cfg.serverPort, '127.0.0.1'), cfg.delayMs)
})

toServer.on('message', (msg) => {
  if (!client) return
  stat.down++
  const now = Date.now()
  if (cfg.burstEveryMs > 0 && (now - t0) % cfg.burstEveryMs < cfg.burstMs) { stat.dropBurst++; return }
  if (Math.random() < cfg.loss) { stat.dropLoss++; return }
  let depart = now
  if (cfg.rateKbps > 0) {
    busyUntil = Math.max(busyUntil, now)
    if (busyUntil - now > cfg.queueMs) { stat.dropQueue++; return }
    busyUntil += (msg.length * 8) / cfg.rateKbps // ms at kbit/s
    depart = busyUntil
  }
  stat.downBytes += msg.length
  const wait = Math.max(0, depart - now) + cfg.delayMs + Math.random() * cfg.jitterMs
  const to = client
  setTimeout(() => toClient.send(msg, to.port, to.address), wait)
})

const bind = (s: dgram.Socket): Promise<number> => new Promise((resolve) => s.bind(0, '127.0.0.1', () => resolve(s.address().port)))
const [clientPort, serverPort] = await Promise.all([bind(toClient), bind(toServer)])

const ctl = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/set') {
    let body = ''
    let tooBig = false
    req.on('data', (c: Buffer) => {
      if (body.length + c.length > MAX_BODY) tooBig = true
      else body += c
    })
    req.on('end', () => {
      try {
        if (tooBig) throw new Error('the body is too large')
        Object.assign(cfg, parseSettings(JSON.parse(body || '{}')))
        res.end('ok')
      } catch (error) {
        res.statusCode = 400
        res.end(error instanceof Error ? error.message : 'bad request')
      }
    })
    return
  }
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ cfg, stat }))
})
ctl.listen(0, '127.0.0.1', () => {
  const address = ctl.address()
  console.log(JSON.stringify({ client: clientPort, server: serverPort, ctl: typeof address === 'object' && address ? address.port : 0 }))
})
