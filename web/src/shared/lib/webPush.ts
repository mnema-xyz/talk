import { ref } from 'vue'
import { api } from './api'
import { within } from './within'
import { isIosDevice, isStandalone, serviceWorkerAllowed } from './pwa'
import {
  decodePushConfig, decodePushSubscription, decodePushSubscriptions, decodePushTestResult,
  type PushConfig, type PushSubscription, type PushTestResult,
} from '../../types/rest'

/**
 * Web Push on this device: subscribing the browser to the server's push
 * service key, listing and removing devices, and receiving the service
 * worker's "open this message" after a click. The server never sees more of
 * the subscription than the browser gives it, and the worker shows what the
 * server sends (see internal/push).
 */

/** Why push cannot be turned on here, or that it can. */
export type PushAvailability = 'ready' | 'needs-install' | 'unsupported'

/** Whether this browser can receive push: it needs a service worker, the Push API and notifications. iPhone and iPad only for the installed app. */
export function pushAvailability(): PushAvailability {
  const capable = serviceWorkerAllowed() && typeof window !== 'undefined' && 'PushManager' in window && 'Notification' in window
  if (capable) return 'ready'
  return isIosDevice() && !isStandalone() ? 'needs-install' : 'unsupported'
}

/** True while this device has push on and the permission still stands. The page then leaves background notifications to the worker. */
export const pushOnThisDevice = ref(false)

function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  const padded = key.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(key.length / 4) * 4, '=')
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0))
}

/** The same fingerprint the server gives a device: the first 32 hex characters of the endpoint's SHA-256. */
export async function endpointFingerprint(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
}

const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Edg\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari'],
]
const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Android/, 'Android'], [/iPhone|iPad|iPod/, 'iOS'], [/Windows/, 'Windows'], [/Mac OS X|Macintosh/, 'macOS'], [/Linux|X11/, 'Linux'],
]

function firstMatch(table: ReadonlyArray<readonly [RegExp, string]>, ua: string): string {
  return table.find(([pattern]) => pattern.test(ua))?.[1] ?? ''
}

/** A short name for this device in the list, like "Firefox on Linux". */
export function deviceLabel(ua = typeof navigator === 'undefined' ? '' : navigator.userAgent): string {
  const browser = firstMatch(BROWSERS, ua)
  const system = firstMatch(SYSTEMS, ua)
  return (browser && system ? `${browser} on ${system}` : browser || system).slice(0, 64)
}

const WORKER_WAIT_MS = 5000

/** The worker's registration once it is active; null when none was registered (a development build, or registration failed). */
async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!await navigator.serviceWorker.getRegistration('/')) return null
  // `ready` never settles while no worker becomes active (a stuck install), so it is not awaited for long.
  let timer: ReturnType<typeof setTimeout> | undefined
  const stuck = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), WORKER_WAIT_MS) })
  try {
    return await Promise.race([navigator.serviceWorker.ready, stuck])
  } finally {
    clearTimeout(timer)
  }
}

/** Waits (not for long) until the worker runs: on a first visit the app asks about push before its worker is installed. */
export async function workerStarted(): Promise<void> {
  if (pushAvailability() === 'ready') await within(navigator.serviceWorker.ready, WORKER_WAIT_MS, null)
}

/** This browser's push subscription, if it has one. */
export async function currentSubscription(): Promise<globalThis.PushSubscription | null> {
  if (pushAvailability() !== 'ready') return null
  return (await registration())?.pushManager.getSubscription() ?? null
}

export async function loadConfig(): Promise<PushConfig> {
  return api('/api/push/config', { decode: decodePushConfig })
}

export async function loadDevices(): Promise<PushSubscription[]> {
  const reply = await api('/api/push/subscriptions', { decode: decodePushSubscriptions })
  return reply.subscriptions
}

/** The server's entry for this browser, if it knows it. */
export async function thisDevice(devices: readonly PushSubscription[]): Promise<PushSubscription | null> {
  const sub = await currentSubscription()
  if (!sub) return null
  const fingerprint = await endpointFingerprint(sub.endpoint)
  return devices.find(d => d.fingerprint === fingerprint) ?? null
}

/** What the server and this browser hold about push here. */
export interface PushState {
  /** The server sends this browser the account's pushes. */
  registered: boolean
  /** The browser has a subscription, whether or not the server knows it. */
  subscribed: boolean
}

/** Reads the state of this device; null where there is nothing to read (no permission, no worker). Throws when the server does not say. */
export async function readPushState(): Promise<PushState | null> {
  if (pushAvailability() !== 'ready' || Notification.permission !== 'granted') return null
  const devices = await loadDevices()
  const worker = await registration()
  if (!worker) return null
  return { registered: !!await thisDevice(devices), subscribed: !!await worker.pushManager.getSubscription() }
}

/** Re-reads whether this device receives push; call after changing it. */
export async function refreshPushState(): Promise<boolean> {
  const state = await readPushState().catch(() => null)
  pushOnThisDevice.value = state?.registered === true
  return pushOnThisDevice.value
}

export type EnableResult = 'enabled' | 'denied' | 'unavailable'

/** How long the push service and the server may take together to register this browser. */
const REGISTER_LIMIT_MS = 20_000

/**
 * Turns push on for this browser: asks for permission (call from a click unless it stands), subscribes and registers the
 * device with the server. `wanted` (is the member who asked still signed in, and have they not said no since?) is asked
 * right before the server is told, because the request counts for whoever is signed in by then, and once more after its
 * answer; a no ends it there. After the limit the answer is no: the member has been told that it failed.
 */
export async function enablePush(config: PushConfig, wanted: () => boolean): Promise<EnableResult> {
  if (pushAvailability() !== 'ready' || !config.enabled || !config.public_key) return 'unavailable'
  const worker = await registration()
  if (!worker) return 'unavailable'
  if (await Notification.requestPermission() !== 'granted') return 'denied'
  let tooLate = false
  const result = await within(register(worker.pushManager, keyBytes(config.public_key), () => !tooLate && wanted()), REGISTER_LIMIT_MS, null)
  tooLate = true
  if (!result) throw new Error('registering for push took too long')
  return result
}

// The newest attempt to turn push on: only that one may undo, a later one stands on the same subscription.
let attempts = 0

async function register(manager: PushManager, key: Uint8Array<ArrayBuffer>, wanted: () => boolean): Promise<EnableResult> {
  const attempt = ++attempts
  let sub = await manager.getSubscription()
  if (sub && !sameKey(sub, key)) {
    await sub.unsubscribe() // made for another server key: useless now
    sub = null
  }
  sub ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  /** Nobody wants it any more: the subscription ends, and with it whatever the server was told. */
  const drop = async (unwanted: globalThis.PushSubscription): Promise<EnableResult> => {
    if (attempt === attempts) await unwanted.unsubscribe().catch(() => false)
    return 'unavailable'
  }
  if (!wanted()) return drop(sub)
  const json = sub.toJSON()
  await api('/api/push/subscriptions', {
    method: 'POST',
    json: { endpoint: json.endpoint ?? sub.endpoint, p256dh: json.keys?.['p256dh'] ?? '', auth: json.keys?.['auth'] ?? '', label: deviceLabel() },
    decode: decodePushSubscription,
  })
  if (!wanted()) return drop(sub)
  pushOnThisDevice.value = true
  return 'enabled'
}

function sameKey(sub: globalThis.PushSubscription, key: Uint8Array): boolean {
  const have = sub.options.applicationServerKey
  if (!have) return false
  const bytes = new Uint8Array(have)
  return bytes.length === key.length && bytes.every((b, i) => b === key[i])
}

/** Removes a device from the account. When it is this browser, its subscription ends too, whether or not the server can be told. */
export async function removeDevice(device: PushSubscription): Promise<void> {
  // Side by side: a stuck worker never keeps a device on the list, and a server that is away never keeps push on here.
  const here = thisDevice([device]).then(mine => mine ? releaseThisDevice() : undefined).catch(() => {})
  try {
    await api(`/api/push/subscriptions/${device.id}`, { method: 'DELETE' })
  } finally {
    await here
  }
}

export async function sendTestPush(): Promise<PushTestResult> {
  return api('/api/push/test', { method: 'POST', decode: decodePushTestResult })
}

export async function setPreview(on: boolean): Promise<void> {
  await api('/api/push/preferences', { method: 'PUT', json: { preview: on } })
}

const RELEASE_WAIT_MS = 2000

/**
 * Ends push for this browser in the browser itself, without asking the server:
 * it must hold when the server cannot be reached. The server drops its entry
 * with the session, or when the push service says the address is gone. Never
 * throws and never holds a sign-out up for long.
 */
export async function releaseThisDevice(): Promise<void> {
  if (pushAvailability() !== 'ready') return
  await within(currentSubscription().then(sub => sub?.unsubscribe()), RELEASE_WAIT_MS, null).catch(() => {})
  pushOnThisDevice.value = false
}

/** Takes back the notifications the worker has on show: they are the previous account's. Never throws. */
export async function closeShownPushes(): Promise<void> {
  if (pushAvailability() !== 'ready') return
  try {
    for (const shown of await (await registration())?.getNotifications() ?? []) shown.close()
  } catch { /* they then stay until somebody closes them */ }
}

/** What the service worker posts after a click on a notification. */
export interface OpenRequest {
  channel_id: string
  message_id: string
  parent_id: string | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function uuidOrNull(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value : null
}

/** Reads the worker's message; anything else is ignored. */
export function parseOpenRequest(data: unknown): OpenRequest | null {
  if (typeof data !== 'object' || data === null) return null
  const d = data as Record<string, unknown>
  const channel = uuidOrNull(d['channel_id'])
  const message = uuidOrNull(d['message_id'])
  if (d['type'] !== 'mnema:open-message' || !channel || !message) return null
  return { channel_id: channel, message_id: message, parent_id: uuidOrNull(d['parent_id']) }
}

/** What the service worker posts after a click on a Talk waiting notice. */
export interface OpenChannelRequest {
  channel_id: string
  channel_slug: string | null
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function slugOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 60 && SLUG.test(value) ? value : null
}

/** Reads the worker's message about a clicked Talk notice; anything else is ignored. */
export function parseOpenChannel(data: unknown): OpenChannelRequest | null {
  if (typeof data !== 'object' || data === null) return null
  const d = data as Record<string, unknown>
  const channel = uuidOrNull(d['channel_id'])
  if (d['type'] !== 'mnema:open-channel' || !channel) return null
  return { channel_id: channel, channel_slug: slugOrNull(d['channel_slug']) }
}

/** Reads the worker's message about a clicked event reminder; anything else is ignored. */
export function parseOpenEvent(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null
  const d = data as Record<string, unknown>
  return d['type'] === 'mnema:open-event' ? uuidOrNull(d['event_id']) : null
}

/** Calls open for every click the service worker reports (openEvent for an event reminder, openChannel for a Talk notice); returns a function that stops listening. */
export function listenForOpenRequests(
  open: (request: OpenRequest) => void,
  openEvent?: (eventId: string) => void,
  openChannel?: (request: OpenChannelRequest) => void,
): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return () => {}
  const handler = (event: MessageEvent) => {
    const request = parseOpenRequest(event.data)
    if (request) {
      open(request)
      return
    }
    const eventId = parseOpenEvent(event.data)
    if (eventId) {
      openEvent?.(eventId)
      return
    }
    const channel = parseOpenChannel(event.data)
    if (channel) openChannel?.(channel)
  }
  navigator.serviceWorker.addEventListener('message', handler)
  return () => navigator.serviceWorker.removeEventListener('message', handler)
}
