// The call the browser runs, loaded when it is first needed. Sealing call media
// (the MLS group, the frame guard and its keys) is about a quarter of a megabyte
// that only members who join a Talk use, so it stays out of the first load:
// canSeal(), which every join awaits first, fetches it, and the app fetches it
// once the page is idle so that a join does not wait for the download.
import type { MediaCall } from './api'

type Engine = Pick<typeof import('./browserCall'), 'browserMediaCall'>

export function lazyBrowserMediaCall(load: () => Promise<Engine> = () => import('./browserCall')): MediaCall {
  let real: MediaCall | null = null
  let loading: Promise<MediaCall> | undefined
  // What the engine was told before it arrived, in the order it was told.
  let queue: Array<(call: MediaCall) => void> = []
  const listeners: Array<(call: MediaCall) => void> = []

  const ready = (): Promise<MediaCall> => {
    loading ??= load().then(({ browserMediaCall }) => {
      const call = browserMediaCall()
      listeners.forEach(attach => attach(call))
      real = call
      const waiting = queue
      queue = []
      waiting.forEach(run => run(call))
      return call
    }, (error: unknown) => {
      loading = undefined
      throw error
    })
    return loading
  }
  const forward = (run: (call: MediaCall) => void) => {
    if (real) { run(real); return }
    queue.push(run)
    ready().catch((error: unknown) => console.error('call media: could not load', error))
  }
  const listen = (attach: (call: MediaCall) => void) => {
    listeners.push(attach)
    if (real) attach(real)
  }

  return {
    start: (channelId, userId) => forward(call => call.start(channelId, userId)),
    roster: ids => forward(call => call.roster(ids)),
    receive: (from, wire) => forward(call => call.receive(from, wire)),
    resume: () => forward(call => call.resume()),
    stop() {
      if (real) real.stop()
      else queue = []
    },
    onKey: (listener: Parameters<MediaCall['onKey']>[0]) => listen(call => call.onKey(listener)),
    onWire: (listener: Parameters<MediaCall['onWire']>[0]) => listen(call => call.onWire(listener)),
    onNotice: (listener: Parameters<MediaCall['onNotice']>[0]) => listen(call => call.onNotice(listener)),
    onVerification: (listener: Parameters<MediaCall['onVerification']>[0]) => listen(call => call.onVerification(listener)),
    // Lines are armed after the join, which awaited canSeal: a call that is not here yet arms nothing.
    protectSender: (sender, source, layer, dtx) => real?.protectSender(sender, source, layer, dtx) ?? false,
    prepareIncoming: receiver => real?.prepareIncoming(receiver) ?? false,
    protectIncoming: (receiver, senderId, source) => real?.protectIncoming(receiver, senderId, source) ?? false,
    // An engine that cannot be fetched cannot seal: the join is refused (never unsealed) and the next join fetches again.
    async canSeal() {
      try {
        const call = await ready()
        return call.canSeal ? await call.canSeal() : true
      } catch (error) {
        console.error('call media: could not load', error)
        return false
      }
    }
  }
}

/** Fetches the engine once the page is idle, so a later join does not wait for the download. */
export function preloadCallMedia(): void {
  const fetchEngine = () => { void import('./browserCall').catch(() => undefined) }
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(fetchEngine, { timeout: 10_000 })
  else setTimeout(fetchEngine, 3000)
}
