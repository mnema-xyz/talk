import { clock } from './clock'
import type { EpochKeys, FrameSource, FrameStats } from './frame'
import { ownScriptUrl } from '../../shared/lib/trustedTypes'
import { frameWorkerDidNotLoad, frameWorkerSource, frameWorkerSpoke, markFrameWorkerFailed, noteFrameWorkerSpoke, onFrameWorkerMissing } from './frameWorkerKeep'

interface KeyedPort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null
  postMessage(data: unknown): void
  close(): void
}

export interface MediaGuard {
  armSender(sender: RTCRtpSender, channelId: string, senderId: string, source: FrameSource, layer?: number, dtx?: boolean): boolean
  /**
   * Arms a receiver. With no sender yet it opens nothing until bindReceiver
   * names the publisher. Arming an armed receiver only names the publisher
   * and what its line carries now.
   */
  armReceiver(receiver: RTCRtpReceiver, channelId: string, senderId: string | null, source?: FrameSource): boolean
  /**
   * With soft, the epoch was reached by a commit that removed nobody: sealing may stay one moment on the epoch left.
   */
  setKey(epoch: number, key: EpochKeys, replace?: boolean, soft?: boolean): void
  /** The keys in use seal nothing any more. They open for as long as those of a group that was left. */
  dropKeys(): void
  /**
   * Lets the call send for this long from now (OwnClock.sendFor); 0 ends it at
   * once. The worker ends it by itself, and starts without a permission.
   */
  maySend(forMs: number): void
  /**
   * False for an armed line of which no frame has reached the worker yet, whether it could be opened or not. A line this
   * guard does not know counts as working: WebKit does not always report the same object for it.
   */
  carried(line: RTCRtpSender | RTCRtpReceiver): boolean
  /** Per publisher, once a second. */
  onStats(listener: (senders: Record<string, FrameStats>) => void): void
  reset(): void
}

interface TransformTarget {
  transform: RTCRtpScriptTransform | null
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isStatsMessage(data: unknown): data is { type: 'stats', senders: unknown } {
  if (!data || typeof data !== 'object') return false
  if (!('type' in data) || data.type !== 'stats') return false
  return 'senders' in data
}

function isCarriedMessage(data: unknown): boolean {
  return !!data && typeof data === 'object' && 'type' in data && data.type === 'carried'
}

function statsOf(entry: unknown): FrameStats | null {
  if (!entry || typeof entry !== 'object' || !('opened' in entry) || !('unreadable' in entry)) return null
  const { opened, unreadable } = entry
  return count(opened) && count(unreadable) ? { opened, unreadable } : null
}

function readStats(data: unknown): Record<string, FrameStats> | null {
  if (!isStatsMessage(data)) return null
  const raw = data.senders
  if (!raw || typeof raw !== 'object') return null
  const out: Record<string, FrameStats> = {}
  for (const [id, entry] of Object.entries(raw)) {
    const stats = statsOf(entry)
    if (stats) out[id] = stats
  }
  return out
}

export function canArm(): boolean {
  return typeof Worker === 'function' && typeof RTCRtpScriptTransform === 'function' && typeof MessageChannel === 'function'
}

type KeyMessage = { type: 'key', epoch: number, key: EpochKeys, replace?: true, soft?: true, seq: number }

interface KeyFields {
  epoch: number
  key: EpochKeys
  seq: number
  replace: boolean
  soft: boolean
}

function keyMessage(fields: KeyFields): KeyMessage {
  const { epoch, key, seq, replace, soft } = fields
  return {
    type: 'key' as const, epoch, key, seq,
    ...(replace ? { replace: true as const } : {}),
    ...(soft && !replace ? { soft: true as const } : {}),
  }
}

/** What a line's transform worker is told about it when it is armed. */
function transformOptions(port: MessagePort, direction: 'send' | 'recv', channelId: string, senderId: string | null, source?: FrameSource, layer?: number, dtx?: boolean) {
  return {
    port,
    direction,
    channelId,
    ...(senderId === null ? {} : { senderId }),
    ...(source === undefined ? {} : { source }),
    ...(layer === undefined ? {} : { layer }),
    ...(dtx ? { dtx: true } : {}),
  }
}

/** Sets a line's transform. Without one the line stays unprotected, which every caller refuses; the rest of the negotiation (and the other lines) must not be lost to it. */
function setTransform(target: TransformTarget, worker: Worker, options: ReturnType<typeof transformOptions>): boolean {
  try {
    target.transform = new RTCRtpScriptTransform(worker, options, [options.port])
    return true
  } catch (error) {
    console.warn('[media] Could not arm a line:', error)
    return false
  }
}

/** The lines of which the worker has seen a frame: it reports the first one of each. */
function firstFrames() {
  const working = new WeakSet<KeyedPort>()
  return {
    listen(port: KeyedPort, onSpoke: () => void) {
      port.onmessage = (event) => {
        if (!isCarriedMessage(event.data)) return
        working.add(port)
        onSpoke()
      }
    },
    /** A line nobody armed here is not called broken. */
    seen: (port: KeyedPort | undefined) => port === undefined || working.has(port),
  }
}

function spawnWorker(onStats: (senders: Record<string, FrameStats>) => void, onDead: () => void): Worker | null {
  if (frameWorkerDidNotLoad()) return null
  const url = frameWorkerSource()
  let worker: Worker
  try {
    worker = new Worker(ownScriptUrl(url), { type: 'module' })
  } catch (error) {
    markFrameWorkerFailed(url)
    console.warn('[media] Could not load the frame worker:', error)
    return null
  }
  worker.onmessage = (event: MessageEvent<unknown>) => {
    noteFrameWorkerSpoke(worker)
    const senders = readStats(event.data)
    if (senders) onStats(senders)
  }
  // A script that never arrived reports an error before it has said anything. One that loaded and then
  // throws is a different fault: the lines stay, and the renewal of a dead line asks again.
  worker.onerror = (event) => {
    event.preventDefault()
    if (frameWorkerSpoke(worker)) return
    markFrameWorkerFailed(url)
    worker.terminate()
    onDead()
    onFrameWorkerMissing()
  }
  return worker
}

/** A port the browser already closed rejects; the call is gone either way. */
function ignoreClosedPort(error: unknown) {
  void error
}

function closeQuietly(port: KeyedPort) {
  try { port.close() } catch (error) { ignoreClosedPort(error) }
}

/**
 * Posts to a line's port. WebKit sometimes refuses to clone the CryptoKeys of a
 * key message ("The object can not be cloned", seen in about one macOS WebKit
 * call in two, on any page), and the next attempt goes through; so a refused
 * post is tried once more before it is given up. The call's one worker also
 * has the key from any other line that delivered it (seq), so a line that
 * stays refused is keyless only until the next key.
 */
function postOrWarn(port: KeyedPort, message: unknown) {
  for (let attempt = 1; ; attempt++) {
    try {
      port.postMessage(message)
      return
    } catch (error) {
      if (attempt < POST_ATTEMPTS) continue
      console.warn('[media] Could not hand the key to a line:', error)
      return
    }
  }
}

const POST_ATTEMPTS = 2

function isValidArmTarget(direction: 'send' | 'recv', channelId: string, senderId: string | null, source?: FrameSource): boolean {
  if (!channelId || senderId === '') return false
  if (direction === 'send') {
    return senderId !== null && source !== undefined
  }
  return true
}

// 'drop' empties the worker for the whole call, so only a reset sends it; a
// replaced line just closes its port and leaves the other lines' keys alone.
function releasePort(ports: Set<KeyedPort>, lines: Map<object, KeyedPort>, port: KeyedPort, dropKeys = false) {
  ports.delete(port)
  for (const [transform, line] of lines) if (line === port) lines.delete(transform)
  if (dropKeys) try { port.postMessage({ type: 'drop' }) } catch (error) { ignoreClosedPort(error) }
  try { port.close() } catch (error) { ignoreClosedPort(error) }
}

/** The one worker of a call: started with the first line, told how long the call may send, ended with the call. */
function callWorker() {
  let worker: Worker | null = null
  let statsListener: ((senders: Record<string, FrameStats>) => void) | null = null
  // Until when the call may send. A worker that starts later is told what is left.
  let sendUntil: number | null = null

  function tellPermit() {
    if (sendUntil !== null) worker?.postMessage({ type: 'send', forMs: sendUntil - clock.now() })
  }

  return {
    shared(): Worker | null {
      if (!canArm() || frameWorkerDidNotLoad()) return null
      if (!worker) {
        worker = spawnWorker(senders => statsListener?.(senders), () => { worker = null })
        if (!worker) return null
        tellPermit()
      }
      return worker
    },
    maySend(forMs: number) {
      sendUntil = clock.now() + forMs
      tellPermit()
    },
    onStats(listener: (senders: Record<string, FrameStats>) => void) { statsListener = listener },
    end() {
      sendUntil = null
      worker?.terminate()
      worker = null
    },
  }
}

// A WebKit receiver object is not the same object every time it is asked for
// (an unreferenced one is collected and made anew), so the receiver alone
// forgot lines that were armed and armed them again: a second transform on a
// line already receiving, which delivered a second or two of frames and then
// none (the member could not be heard for the rest of the call). Receiving
// lines are therefore also found through the transform they were armed with,
// held strongly so that the object the receiver reports stays the same one.

/** One worker seals every local track and opens every remote track of this call. */
export function createMediaGuard(): MediaGuard {
  const worker = callWorker()
  const ports = new Set<KeyedPort>()
  // The port of the line each sender or receiver carries now, so arming it
  // again (renegotiation, a replaced track) releases the port it replaces.
  let armed = new WeakMap<TransformTarget, KeyedPort>()
  let lines = new Map<object, KeyedPort>()
  const reports = firstFrames()
  // The last key message, given to a line armed later; seq lets the shared
  // worker apply a message once however many lines deliver it.
  let current: KeyMessage | null = null
  let seq = 0

  function arm(target: TransformTarget, direction: 'send' | 'recv', channelId: string, senderId: string | null, source?: FrameSource, layer?: number, dtx?: boolean): boolean {
    if (!isValidArmTarget(direction, channelId, senderId, source)) return false
    const currentWorker = worker.shared()
    if (!currentWorker) return false
    const channel = new MessageChannel()
    if (!setTransform(target, currentWorker, transformOptions(channel.port2, direction, channelId, senderId, source, layer, dtx))) {
      closeQuietly(channel.port1)
      return false
    }
    const replaced = armed.get(target)
    if (replaced) releasePort(ports, lines, replaced)
    ports.add(channel.port1)
    reports.listen(channel.port1, () => noteFrameWorkerSpoke(currentWorker))
    armed.set(target, channel.port1)
    if (direction === 'recv' && target.transform) lines.set(target.transform, channel.port1)
    // A browser that cannot clone the key message (it holds CryptoKeys) leaves
    // the line without a key: it opens and seals nothing until setKey reaches it.
    if (current) postOrWarn(channel.port1, current)
    return true
  }

  function armIncoming(receiver: RTCRtpReceiver, channelId: string, senderId: string | null, source?: FrameSource): boolean {
    const port = receiver.transform ? lines.get(receiver.transform) : undefined
    // Browsers only apply a receiver transform that was set before the line
    // started receiving, so a prepared receiver keeps its transform and is
    // told who publishes on it and what it carries.
    if (port) {
      if (senderId === null) return true
      port.postMessage({ type: 'sender', senderId, ...(source === undefined ? {} : { source }) })
      return true
    }
    return arm(receiver, 'recv', channelId, senderId, source)
  }

  return {
    armSender: (sender, channelId, senderId, source, layer, dtx) => arm(sender, 'send', channelId, senderId, source, layer, dtx),
    armReceiver: armIncoming,
    setKey(epoch, key, replace = false, soft = false) {
      seq += 1
      const message = keyMessage({ epoch, key, seq, replace, soft })
      current = message
      for (const port of ports) postOrWarn(port, message)
    },
    carried(line) {
      return reports.seen((line.transform ? lines.get(line.transform) : undefined) ?? armed.get(line))
    },
    dropKeys() {
      seq += 1
      current = null
      for (const port of ports) port.postMessage({ type: 'leave', seq })
    },
    maySend: worker.maySend,
    onStats: worker.onStats,
    reset() {
      current = null
      for (const port of [...ports]) releasePort(ports, lines, port, true)
      armed = new WeakMap()
      lines = new Map()
      worker.end()
    },
  }
}
