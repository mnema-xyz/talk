// The frame worker's file name changes with its bytes, and a server only has its own. A page that is
// already open would ask for the old name after an update and get nothing, so the page fetches that
// file when it starts and keeps the copy. A call then starts the worker from the copy. The dev
// server's address stays put, and its module imports the sources next to it, which a copy would drop.
import mediaFrameWorkerUrl from './mediaFrameWorker.ts?worker&url'
import { forgetOwnWorkerBlob, keepOwnWorkerScript } from '../../shared/lib/trustedTypes'

let held: string | null = null
let failed = false
let loading: Promise<void> | null = null
const spoken = new WeakSet<Worker>()
let tellMissing: (() => void) | null = null

/** The address to start the worker from: the kept copy, or the file the page was built with. */
export function frameWorkerSource(): string {
  return held ?? mediaFrameWorkerUrl
}

/** True once the worker itself failed to load on this attempt and no copy is held. */
export function frameWorkerDidNotLoad(): boolean {
  return failed && held === null
}

/** The worker started from `used` never loaded. A copy kept under another address stays. */
export function markFrameWorkerFailed(used: string): void {
  if (held !== null && held !== used) return
  if (held === used) {
    forgetOwnWorkerBlob(used)
    held = null
  }
  failed = true
}

export function noteFrameWorkerSpoke(worker: Worker): void {
  spoken.add(worker)
}

export function frameWorkerSpoke(worker: Worker): boolean {
  return spoken.has(worker)
}

/** What to tell the member when the worker's script did not load. The call registers this. */
export function whenFrameWorkerMissing(tell: () => void): void {
  tellMissing = tell
}

export function onFrameWorkerMissing(): void {
  if (frameWorkerDidNotLoad()) tellMissing?.()
}

/** A test page starts again. The member's page keeps the copy until it is closed. */
export function resetKeptFrameWorker(): void {
  held = null
  failed = false
  loading = null
  forgetOwnWorkerBlob()
}

function readBundledWorker(): Promise<string | null> {
  if (import.meta.env.DEV) return Promise.resolve(null)
  return keepOwnWorkerScript(mediaFrameWorkerUrl)
}

/**
 * Fetches the bundled worker once and keeps its blob. A failed fetch never
 * blocks Talks: the next join tries again and falls back to the asset address.
 */
export function loadFrameWorker(read: () => Promise<string | null> = readBundledWorker): Promise<void> {
  if (held !== null) return Promise.resolve()
  if (loading) return loading
  const run = read().then(url => {
    if (loading !== run) return
    if (url) {
      held = url
      failed = false
    }
  }).catch(() => {
    // A passing fetch failure leaves Talks unblocked; the next join tries again.
  }).finally(() => {
    if (loading === run) loading = null
  })
  loading = run
  return run
}

/** Called when a join starts: clears a past worker-load failure and tries keeping a copy again. */
export function retryFrameWorker(): void {
  if (held === null) failed = false
  void loadFrameWorker()
}
