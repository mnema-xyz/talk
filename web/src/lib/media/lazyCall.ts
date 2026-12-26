// The call the browser runs, loaded when it is first needed. Sealing call media
// (the MLS group, the frame guard and its keys) is about a quarter of a megabyte
// that only members who join a Talk use, so it stays out of the first load:
// canSeal(), which every join awaits first, fetches it, and the app fetches it
// once the page is idle so that a join does not wait for the download.
import type { CallListener, MediaCall } from './api'
import { loadFrameWorker, retryFrameWorker } from './frameWorkerKeep'

/** How many calls may wait for an engine that has not loaded. */
export const MAX_QUEUED = 256
/** How long a join waits for the engine to load before it is refused. */
export const ENGINE_WAIT_MS = 15_000

type Engine = Pick<typeof import('./lineCall'), 'lineMediaCall'>

export function lazyBrowserMediaCall(load: () => Promise<Engine> = () => import('./lineCall')): MediaCall {
  let real: MediaCall | null = null
  let loading: Promise<MediaCall> | undefined
  // What the engine was told before it arrived, in the order it was told.
  let queue: Array<(call: MediaCall) => void> = []
  let listener: CallListener | null = null

  const ready = (): Promise<MediaCall> => {
    loading ??= load().then(({ lineMediaCall }) => {
      // A slower earlier attempt that arrives after a newer one built the engine adds nothing.
      if (real) return real
      const call = lineMediaCall()
      if (listener) call.listen(listener)
      real = call
      const waiting = queue
      queue = []
      waiting.forEach(run => run(call))
      return call
    }).catch((error: unknown) => {
      // A load that failed, and an engine that threw when it was built, leave
      // nothing behind: the next join tries again.
      loading = undefined
      throw error
    })
    return loading
  }
  const forward = (run: (call: MediaCall) => void) => {
    if (real) { run(real); return }
    // While the engine cannot load, what waits for it is bounded. Nothing
    // leaves unsealed in the meantime (every line is armed through the engine),
    // so dropping the overflow only means the call cannot go on.
    if (queue.length >= MAX_QUEUED) return
    queue.push(run)
    ready().catch((error: unknown) => console.error('call media: could not load', error))
  }

  return {
    start: (channelId, userId) => forward(call => call.start(channelId, userId)),
    // The start may still wait for the engine: this one comes after it.
    enter: () => ready().then(call => call.enter()),
    lost: () => forward(call => call.lost()),
    receive: (type, n, body) => forward(call => call.receive(type, n, body)),
    answered: sentAt => real?.answered(sentAt),
    stop() {
      if (real) real.stop()
      else queue = []
    },
    listen(next) {
      listener = next
      real?.listen(next)
    },
    // Lines are armed after the join, which awaited canSeal: a call that is not here yet arms nothing.
    protectSender: (sender, source, layer, dtx) => real?.protectSender(sender, source, layer, dtx) ?? false,
    prepareIncoming: receiver => real?.prepareIncoming(receiver) ?? false,
    protectIncoming: (receiver, senderId, source) => real?.protectIncoming(receiver, senderId, source) ?? false,
    carried: line => real?.carried?.(line) ?? true,
    unreadableSince: () => real?.unreadableSince?.() ?? new Map<string, number>(),
    // An engine that cannot be fetched cannot seal: the join is refused (never unsealed) with a rejection, so
    // the caller can tell it from a browser that cannot seal; the next join fetches again.
    async canSeal() {
      retryFrameWorker()
      const call = await withinLimit(ready()).catch((error: unknown) => {
        console.error('call media: could not load', error)
        if (!real) loading = undefined // a download that never settled is asked for again
        throw error
      })
      return call.canSeal ? await call.canSeal() : true
    }
  }
}

/** The promise, or a rejection when it has not settled in ENGINE_WAIT_MS (a stalled download must not hold a join forever). */
function withinLimit<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('call media: the engine did not load in time')), ENGINE_WAIT_MS)
  })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

/**
 * Fetches the engine once the page is idle, so a later join does not wait for the download.
 * The frame worker is fetched now and kept: its file name changes when it changes, and an open
 * page would otherwise ask for a name the next version no longer has.
 */
export function preloadCallMedia(): void {
  void loadFrameWorker()
  const fetchEngine = () => { void import('./lineCall').catch(() => undefined) }
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(fetchEngine, { timeout: 10_000 })
  else setTimeout(fetchEngine, 3000)
}
