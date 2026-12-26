import { within } from './within.ts'

/**
 * Who is signed in in this browser, noted by the page where the service worker
 * can read it (a worker has no localStorage). The worker shows a push to this
 * account only, so what the server still believes about the device never
 * decides alone: a sign-out holds here even when the server heard nothing.
 */
export interface DeviceAccount {
  /** null: nobody is signed in. */
  id: string | null
  /** The account has push on here; only then may the worker renew a subscription the browser replaced. */
  push: boolean
}

const CACHE = 'mnema-device'
const KEY = '/device-account'

/** The note, or null when the page has not left one yet (it is older than this) or it cannot be read. */
export async function readDeviceAccount(storage: CacheStorage): Promise<DeviceAccount | null> {
  try {
    const note: unknown = await (await (await storage.open(CACHE)).match(KEY))?.json()
    if (typeof note !== 'object' || note === null) return null
    const { id, push } = note as Record<string, unknown>
    return typeof id === 'string' || id === null ? { id, push: push === true } : null
  } catch {
    return null
  }
}

const WRITE_LIMIT_MS = 5000
// One change after the other, in the order they were asked for: a sign-in never overtakes the sign-out before it.
let writing: Promise<unknown> = Promise.resolve()

/** Changes the note; `next` gets the present one and answers null to leave it. Never throws. */
export function noteDeviceAccount(next: (now: DeviceAccount | null) => DeviceAccount | null): Promise<unknown> {
  const change = async () => {
    const note = next(await readDeviceAccount(caches))
    if (note) await (await caches.open(CACHE)).put(KEY, new Response(JSON.stringify(note)))
  }
  writing = writing.then(() => within(change(), WRITE_LIMIT_MS, null)).catch(() => {}) // no cache storage: the worker then asks the server
  return writing
}
