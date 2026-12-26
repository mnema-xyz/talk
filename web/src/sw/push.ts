// Web Push in the service worker: showing a notification for a push, and
// opening the app at the message when it is clicked. The server composes the
// finished text (in the member's language), so nothing here is translated.

import { readDeviceAccount, type DeviceAccount } from '../shared/lib/deviceAccount.ts'

/** What the server sends (see internal/push/payload.go); unknown fields are ignored. */
export interface PushMessage {
  /** The account it is for; null from a server that does not say. */
  userId: string | null
  type: 'message' | 'test' | 'event'
  title: string
  body: string
  tag: string
  timestamp: number
  channelId: string | null
  /** The channel's web address (absent for direct messages). */
  channelSlug: string | null
  messageId: string | null
  parentId: string | null
  /** The community event a reminder is about. */
  eventId: string | null
  mention: boolean
}

/** What a click on a reminder of an event carries to the app. */
export interface OpenEvent {
  type: 'mnema:open-event'
  event_id: string
}

/** What a click on a Talk waiting notice carries to the app. */
export interface OpenChannel {
  type: 'mnema:open-channel'
  channel_id: string
  channel_slug: string | null
}

/** What a click carries from the notification to the app. */
export interface OpenMessage {
  type: 'mnema:open-message'
  channel_id: string
  message_id: string
  parent_id: string | null
}

interface NotificationLike {
  data?: unknown
  close(): void
}

export interface ClientLike {
  visibilityState?: string
  focus(): Promise<unknown>
  postMessage(message: unknown): void
}

export interface PushScope {
  registration: {
    showNotification(title: string, options: Record<string, unknown>): Promise<void>
    getNotifications(filter?: { tag?: string }): Promise<NotificationLike[]>
    pushManager: {
      getSubscription(): Promise<{ unsubscribe(): Promise<boolean> } | null>
      subscribe(options: unknown): Promise<{ toJSON(): { endpoint?: string, keys?: Record<string, string> } }>
    }
  }
  caches: CacheStorage
  clients: {
    matchAll(options: { type: 'window', includeUncontrolled: boolean }): Promise<ClientLike[]>
    openWindow(url: string): Promise<unknown>
  }
  navigator?: { userAgent?: string, setAppBadge?(count: number): Promise<void>, clearAppBadge?(): Promise<void> }
  fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

export interface PushEventLike {
  data: { json(): unknown } | null
  waitUntil(work: Promise<unknown>): void
}

export interface ClickEventLike {
  notification: NotificationLike
  waitUntil(work: Promise<unknown>): void
}

export interface SubscriptionChangeEventLike {
  oldSubscription: { options: unknown } | null
  waitUntil(work: Promise<unknown>): void
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_TEXT = 512
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length <= MAX_TEXT ? value : null
}

function slug(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 60 && SLUG.test(value) ? value : null
}

function id(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null
}

/** Reads a push payload; anything that is not one of ours is refused. */
export function parsePush(raw: unknown): PushMessage | null {
  if (typeof raw !== 'object' || raw === null) return null
  const p = raw as Record<string, unknown>
  const title = text(p['title'])
  const body = text(p['body'])
  if (p['v'] !== 1 || (p['type'] !== 'message' && p['type'] !== 'test' && p['type'] !== 'event') || title === null || body === null) return null
  return {
    userId: id(p['user_id']),
    type: p['type'],
    title,
    body,
    tag: text(p['tag']) ?? p['type'],
    timestamp: typeof p['ts'] === 'number' && Number.isFinite(p['ts']) ? p['ts'] : Date.now(),
    channelId: id(p['channel_id']),
    channelSlug: slug(p['channel_slug']),
    messageId: id(p['message_id']),
    parentId: id(p['parent_id']),
    eventId: id(p['event_id']),
    mention: p['mention'] === true,
  }
}

function readPayload(event: PushEventLike): unknown {
  try {
    return event.data ? event.data.json() : null
  } catch {
    return null
  }
}

/** Notification options of a push. The tag is the channel: the page's own notification of the same message replaces it instead of doubling it. */
export function notificationOptions(message: PushMessage): Record<string, unknown> {
  return {
    body: message.body,
    tag: message.tag,
    renotify: true,
    icon: '/pwa-icon-192.png',
    badge: '/pwa-badge-96.png',
    timestamp: message.timestamp,
    data: { channel_id: message.channelId, channel_slug: message.channelSlug, message_id: message.messageId, parent_id: message.parentId, event_id: message.eventId },
  }
}

async function appIsOnScreen(scope: PushScope): Promise<boolean> {
  const windows = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })
  return windows.some(w => w.visibilityState === 'visible')
}

/** The app icon shows how many notifications wait; the page replaces it with the real unread count while it is open. */
async function updateBadge(scope: PushScope): Promise<void> {
  const nav = scope.navigator
  if (!nav) return
  try {
    const waiting = (await scope.registration.getNotifications()).length
    if (waiting > 0) await nav.setAppBadge?.(waiting)
    else await nav.clearAppBadge?.()
  } catch { /* a badge is a nicety */ }
}

/** WebKit (Safari, every iOS browser) revokes a subscription whose pushes show nothing. */
function isWebKit(scope: PushScope): boolean {
  const ua = scope.navigator?.userAgent ?? ''
  return ua.includes('AppleWebKit') && !/Chrome\/|Chromium|Edg\/|OPR\//.test(ua)
}

/** Says that there is something, and nothing about it. */
const NEUTRAL = { title: 'Mnema Talk', options: { body: '', tag: 'mnema', renotify: true, icon: '/pwa-icon-192.png', badge: '/pwa-badge-96.png', data: null } }

/** WebKit insists on a notification for every push: it is shown silently and taken back at once. */
async function showAndTakeBack(scope: PushScope, title: string, options: Record<string, unknown> & { tag: string }): Promise<void> {
  await scope.registration.showNotification(title, { ...options, silent: true, renotify: false })
  try {
    for (const n of await scope.registration.getNotifications({ tag: options.tag })) n.close()
  } catch { /* the notification then simply stays */ }
}

const ASK_LIMIT_MS = 10_000

/**
 * Who is signed in in this browser: what the page noted. Where it has not yet
 * (the app was not opened since the update that brought the note), the server
 * says whose session the browser holds. undefined: nobody can tell.
 */
async function signedInHere(scope: PushScope): Promise<DeviceAccount | undefined> {
  const note = await readDeviceAccount(scope.caches)
  if (note) return note
  try {
    const res = await scope.fetch('/api/auth/me', { credentials: 'same-origin', signal: AbortSignal.timeout(ASK_LIMIT_MS) })
    if (res.status === 401) return { id: null, push: false }
    const account = id((await res.json() as { id?: unknown }).id)
    return account ? { id: account, push: true } : undefined
  } catch {
    return undefined
  }
}

/** A push for somebody who is not signed in here: nothing of it is shown. Where no push belongs to who is (or nobody is), the subscription is a leftover and ends. */
async function dropPush(scope: PushScope, reader: DeviceAccount | undefined): Promise<void> {
  if (isWebKit(scope)) await showAndTakeBack(scope, NEUTRAL.title, NEUTRAL.options)
  if (reader && !reader.push) await (await scope.registration.pushManager.getSubscription())?.unsubscribe()
}

/**
 * A push arrived. It is shown only to the account it is for (signedInHere);
 * one that does not name its account says no more than that there is something.
 * Messages are not shown while the app is on screen (it shows them itself);
 * the test push always is.
 */
export async function onPush(scope: PushScope, event: PushEventLike): Promise<void> {
  const message = parsePush(readPayload(event))
  const reader = await signedInHere(scope)
  if (!reader?.id || (message?.userId && message.userId !== reader.id)) return dropPush(scope, reader)
  const { title, options } = message?.userId ? { title: message.title, options: { ...notificationOptions(message), tag: message.tag } } : NEUTRAL
  if (message?.type === 'message' && await appIsOnScreen(scope)) {
    if (!isWebKit(scope)) return
    await showAndTakeBack(scope, title, options)
  } else await scope.registration.showNotification(title, options)
  await updateBadge(scope)
}

/** Where a click leads: the message in its channel (a thread reply opens at its root), the Talk of a waiting notice, or the event of a reminder. */
export function openTarget(data: unknown): { url: string, message: OpenMessage | OpenEvent | OpenChannel | null } {
  const d = typeof data === 'object' && data !== null ? data as Record<string, unknown> : {}
  const event = id(d['event_id'])
  // A reminder of an event opens the event; a closed app reads the address.
  if (event) return { url: `/?event=${event}`, message: { type: 'mnema:open-event', event_id: event } }
  const channel = id(d['channel_id'])
  if (!channel) return { url: '/', message: null }
  const channelSlug = slug(d['channel_slug'])
  const message = id(d['message_id'])
  if (!message) {
    // A Talk waiting notice carries a channel without a message id and opens the Talk.
    return {
      url: `/v/${channelSlug ?? channel}`,
      message: { type: 'mnema:open-channel', channel_id: channel, channel_slug: channelSlug },
    }
  }
  const parent = id(d['parent_id'])
  return {
    // The slug is the canonical address; without it (a conversation) the id
    // route opens and the app rewrites it.
    url: `/c/${channelSlug ?? channel}/m/${parent ?? message}`,
    message: { type: 'mnema:open-message', channel_id: channel, message_id: message, parent_id: parent },
  }
}

/** A notification was clicked: focus the app (a tab on screen first) and tell it which message to show, or open it. */
export async function onNotificationClick(scope: PushScope, event: ClickEventLike): Promise<void> {
  event.notification.close()
  const target = openTarget(event.notification.data)
  const windows = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const window = windows.find(w => w.visibilityState === 'visible') ?? windows[0]
  if (window) {
    await window.focus()
    if (target.message) window.postMessage(target.message)
  } else {
    await scope.clients.openWindow(target.url)
  }
  await updateBadge(scope)
}

/**
 * The browser replaced the subscription: subscribe again the same way and tell
 * the server. The server files it under whoever is signed in, so only when that
 * account has push on here.
 */
export async function onSubscriptionChange(scope: PushScope, event: SubscriptionChangeEventLike): Promise<void> {
  const note = await readDeviceAccount(scope.caches)
  if (!event.oldSubscription || !note?.id || !note.push) return
  const fresh = (await scope.registration.pushManager.subscribe(event.oldSubscription.options)).toJSON()
  if (!fresh.endpoint || !fresh.keys?.['p256dh'] || !fresh.keys['auth']) return
  const res = await scope.fetch('/api/push/subscriptions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ endpoint: fresh.endpoint, p256dh: fresh.keys['p256dh'], auth: fresh.keys['auth'], label: '' }),
  })
  // Surfaced through waitUntil; the page re-syncs the subscription when it opens.
  if (!res.ok) throw new Error(`push re-registration failed: ${res.status}`)
}
