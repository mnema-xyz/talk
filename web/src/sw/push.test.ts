import { describe, expect, it, vi } from 'vitest'
import { notificationOptions, onNotificationClick, onPush, onSubscriptionChange, openTarget, parsePush } from './push'
import type { ClientLike, PushScope } from './push'
import { MemoryCaches } from './cacheStorage.fixture'

const ME = '99999999-9999-4999-8999-999999999999'
const OTHER = '88888888-8888-4888-8888-888888888888'

const CHANNEL = '11111111-1111-4111-8111-111111111111'
const MESSAGE = '22222222-2222-4222-8222-222222222222'
const ROOT = '33333333-3333-4333-8333-333333333333'
const EVENT = '44444444-4444-4444-8444-444444444444'

const payload = (over: Record<string, unknown> = {}) => ({
  v: 1, user_id: ME, type: 'message', title: 'Alice (#general)', body: 'Hello', tag: CHANNEL, ts: 1_700_000_000_000,
  channel_id: CHANNEL, message_id: MESSAGE, mention: false, ...over,
})

function client(visibilityState: string) {
  return { visibilityState, focus: vi.fn(async () => {}), postMessage: vi.fn<(message: unknown) => void>() } satisfies ClientLike
}

/** The note the page leaves about who is signed in; null: none yet. */
type Note = { id: string | null, push: boolean } | null

function noted(note: Note): CacheStorage {
  const caches = new MemoryCaches()
  if (note) void caches.open('mnema-device').then(c => c.put('/device-account', new Response(JSON.stringify(note))))
  return caches.asStorage()
}

function scope(options: { windows?: ClientLike[], waiting?: number, userAgent?: string, note?: Note } = {}) {
  const shown: Array<{ title: string, options: Record<string, unknown>, closed?: boolean }> = []
  const nav = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) }
  const subscribe = vi.fn(async () => ({ toJSON: () => ({ endpoint: 'https://push.example/new', keys: { p256dh: 'PUB', auth: 'SECRET' } }) }))
  const unsubscribe = vi.fn(async () => true)
  const fetch = vi.fn(async () => new Response(null, { status: 201 }))
  const s: PushScope = {
    registration: {
      showNotification: async (title, opts) => { shown.push({ title, options: opts }) },
      getNotifications: async (filter) => {
        if (filter?.tag) return shown.filter(n => n.options['tag'] === filter.tag).map(n => ({ close: () => { n.closed = true } }))
        return Array.from({ length: options.waiting ?? shown.length }, () => ({ close: () => {} }))
      },
      pushManager: { subscribe, getSubscription: async () => ({ unsubscribe }) },
    },
    caches: noted(options.note === undefined ? { id: ME, push: true } : options.note),
    clients: { matchAll: async () => options.windows ?? [], openWindow: vi.fn(async () => null) },
    navigator: { ...nav, ...(options.userAgent === undefined ? {} : { userAgent: options.userAgent }) },
    fetch,
  }
  return { scope: s, shown, nav: s.navigator as typeof nav, subscribe, unsubscribe, fetch }
}

const event = (data: unknown) => ({ data: data === null ? null : { json: () => data }, waitUntil: vi.fn() })

describe('reading a push', () => {
  it('accepts the server payload and normalises the ids', () => {
    expect(parsePush(payload({ parent_id: ROOT.toUpperCase(), mention: true }))).toEqual({
      userId: ME, type: 'message', title: 'Alice (#general)', body: 'Hello', tag: CHANNEL, timestamp: 1_700_000_000_000,
      channelId: CHANNEL, channelSlug: null, messageId: MESSAGE, parentId: ROOT, eventId: null, mention: true,
    })
  })

  it('refuses what is not ours', () => {
    for (const bad of [null, 'text', 42, {}, payload({ v: 2 }), payload({ type: 'other' }), payload({ title: 7 }), payload({ body: 'x'.repeat(600) })]) {
      expect(parsePush(bad)).toBeNull()
    }
  })

  it('drops ids that are not UUIDs, so they cannot shape a URL', () => {
    const parsed = parsePush(payload({ channel_id: '../../admin', message_id: 'x', parent_id: 5, tag: undefined, ts: 'now' }))
    expect(parsed).toMatchObject({ channelId: null, channelSlug: null, messageId: null, parentId: null, tag: 'message' })
    expect(Number.isFinite(parsed?.timestamp)).toBe(true)
  })

  it('tags the notification with the channel so the page\'s own one replaces it', () => {
    const options = notificationOptions(parsePush(payload())!)
    expect(options).toMatchObject({ body: 'Hello', tag: CHANNEL, renotify: true, icon: '/pwa-icon-192.png', badge: '/pwa-badge-96.png' })
    expect(options['data']).toEqual({ channel_id: CHANNEL, channel_slug: null, message_id: MESSAGE, parent_id: null, event_id: null })
  })

  it('reads the event of a reminder and keeps it in the click data', () => {
    const parsed = parsePush(payload({ type: 'event', channel_id: CHANNEL, message_id: undefined, event_id: EVENT.toUpperCase(), title: 'Game night', body: 'Starts in 15 minutes' }))
    expect(parsed).toMatchObject({ type: 'event', title: 'Game night', eventId: EVENT, messageId: null })
    expect(notificationOptions(parsed!)['data']).toMatchObject({ event_id: EVENT, channel_id: CHANNEL })
  })
})

describe('a push arrives', () => {
  it('shows the notification and puts the number of waiting ones on the app icon', async () => {
    const { scope: s, shown, nav } = scope({ windows: [client('hidden')] })
    await onPush(s, event(payload()))
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({ title: 'Alice (#general)', options: { body: 'Hello' } })
    expect(nav.setAppBadge).toHaveBeenCalledWith(1)
  })

  it('shows nothing for a message while the app is on screen: the page shows it itself', async () => {
    const { scope: s, shown } = scope({ windows: [client('hidden'), client('visible')] })
    await onPush(s, event(payload()))
    expect(shown).toEqual([])
  })

  it('on WebKit shows the message silently and takes it back, or the subscription is revoked', async () => {
    const safari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
    const { scope: s, shown } = scope({ windows: [client('visible')], userAgent: safari })
    await onPush(s, event(payload()))
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({ options: { silent: true, renotify: false }, closed: true })
  })

  it('keeps a Chromium browser quiet while the app is on screen even though its user agent says WebKit', async () => {
    const chrome = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
    const { scope: s, shown } = scope({ windows: [client('visible')], userAgent: chrome })
    await onPush(s, event(payload()))
    expect(shown).toEqual([])
  })

  it('always shows the test push, even with the app on screen', async () => {
    const { scope: s, shown } = scope({ windows: [client('visible')] })
    await onPush(s, event(payload({ type: 'test', title: 'Mnema Talk', body: 'Push works', tag: 'test', channel_id: undefined, message_id: undefined })))
    expect(shown).toHaveLength(1)
    expect(shown[0]?.title).toBe('Mnema Talk')
  })

  it('shows an event reminder with its title and text, even with the app on screen', async () => {
    const { scope: s, shown } = scope({ windows: [client('visible')] })
    await onPush(s, event(payload({ type: 'event', title: 'Game night', body: 'Starts in 15 minutes', tag: 'event:1', message_id: undefined })))
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({ title: 'Game night', options: { body: 'Starts in 15 minutes', tag: 'event:1' } })
  })

  it('still shows something for a payload it cannot read, as the browser requires', async () => {
    for (const data of [null, { v: 1 }, 'not an object']) {
      const { scope: s, shown } = scope()
      await onPush(s, event(data))
      expect(shown).toHaveLength(1)
      expect(shown[0]?.title).toBe('Mnema Talk')
    }
    const broken = { data: { json: () => { throw new SyntaxError('bad') } }, waitUntil: vi.fn() }
    const { scope: s, shown } = scope()
    await onPush(s, broken)
    expect(shown).toHaveLength(1)
  })

  it('clears the badge when no notification is left, and survives a browser without one', async () => {
    const { scope: s, nav } = scope({ waiting: 0 })
    await onPush(s, event(payload()))
    expect(nav.clearAppBadge).toHaveBeenCalled()
    const { scope: bare } = scope()
    delete (bare as { navigator?: unknown }).navigator
    await expect(onPush(bare, event(payload()))).resolves.toBeUndefined()
  })

  it('does not fail when the badge cannot be set', async () => {
    const { scope: s, nav } = scope()
    nav.setAppBadge.mockRejectedValueOnce(new Error('denied'))
    await expect(onPush(s, event(payload()))).resolves.toBeUndefined()
  })
})

describe('whose push it is', () => {
  it.each<[string, Note]>([['nobody is signed in', { id: null, push: false }], ['somebody else without push is signed in', { id: OTHER, push: false }]])('shows nothing while %s, and ends the leftover subscription', async (_who, note) => {
    const { scope: s, shown, unsubscribe, fetch } = scope({ note })
    for (const type of ['message', 'event', 'test']) await onPush(s, event(payload({ type })))
    expect(shown).toEqual([])
    expect(unsubscribe).toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled() // whatever the server believes
  })

  it('shows nothing of a push for somebody else, and leaves the push of who is signed in alone', async () => {
    const { scope: s, shown, unsubscribe } = scope({ note: { id: OTHER, push: true } })
    await onPush(s, event(payload()))
    expect(shown).toEqual([])
    expect(unsubscribe).not.toHaveBeenCalled()
  })

  it('on WebKit, which insists on a notification, shows an empty one and takes it back', async () => {
    const { scope: s, shown } = scope({ note: { id: null, push: false }, userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 (KHTML, like Gecko)' })
    await onPush(s, event(payload()))
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({ title: 'Mnema Talk', closed: true, options: { body: '', silent: true, data: null } })
  })

  it('asks the server whose session it is while the page has left no note', async () => {
    const answers: Array<[() => Promise<Response>, number]> = [
      [async () => Response.json({ id: ME }), 1],
      [async () => Response.json({ id: OTHER }), 0],
      [async () => new Response(null, { status: 401 }), 0],
      [async () => Response.json({ error: 'busy' }, { status: 503 }), 0],
      [async () => { throw new TypeError('offline') }, 0],
    ]
    for (const [answer, count] of answers) {
      const { scope: s, shown, fetch } = scope({ note: null })
      fetch.mockImplementationOnce(answer)
      await onPush(s, event(payload()))
      expect(shown).toHaveLength(count)
      expect(fetch).toHaveBeenCalledWith('/api/auth/me', expect.objectContaining({ credentials: 'same-origin' }))
    }
  })

  it('says only that there is something when the push does not name its account', async () => {
    const { scope: s, shown } = scope()
    await onPush(s, event(payload({ user_id: undefined })))
    expect(shown.map(n => [n.title, n.options['body'], n.options['data']])).toEqual([['Mnema Talk', '', null]])
  })
})

describe('a notification is clicked', () => {
  const click = (data: unknown) => ({ notification: { data, close: vi.fn() }, waitUntil: vi.fn() })

  it('where to go: the message, or the root of its thread, or the start page', () => {
    expect(openTarget({ channel_id: CHANNEL, message_id: MESSAGE, parent_id: null }).url).toBe(`/c/${CHANNEL}/m/${MESSAGE}`)
    expect(openTarget({ channel_id: CHANNEL, message_id: MESSAGE, parent_id: ROOT }).url).toBe(`/c/${CHANNEL}/m/${ROOT}`)
    expect(openTarget({ channel_id: CHANNEL, message_id: MESSAGE, parent_id: ROOT }).message).toEqual({
      type: 'mnema:open-message', channel_id: CHANNEL, message_id: MESSAGE, parent_id: ROOT,
    })
    for (const odd of [undefined, null, 'x', {}, { channel_id: '../x', message_id: MESSAGE }, { event_id: '../x' }]) {
      expect(openTarget(odd)).toEqual({ url: '/', message: null })
    }
  })

  it('an event reminder opens the event: by message to an open app, by address to a closed one', async () => {
    const data = { channel_id: CHANNEL, event_id: EVENT }
    expect(openTarget(data)).toEqual({ url: `/?event=${EVENT}`, message: { type: 'mnema:open-event', event_id: EVENT } })
    const open = client('visible')
    const { scope: s } = scope({ windows: [open], waiting: 0 })
    await onNotificationClick(s, click(data))
    expect(open.focus).toHaveBeenCalled()
    expect(open.postMessage).toHaveBeenCalledWith({ type: 'mnema:open-event', event_id: EVENT })
    const closed = scope({ windows: [], waiting: 0 })
    await onNotificationClick(closed.scope, click(data))
    expect(closed.scope.clients.openWindow).toHaveBeenCalledWith(`/?event=${EVENT}`)
  })

  it('a Talk waiting notice (channel without message_id) opens the Talk', async () => {
    const withSlug = { channel_id: CHANNEL, channel_slug: 'lounge', message_id: null, parent_id: null }
    expect(openTarget(withSlug)).toEqual({
      url: '/v/lounge',
      message: { type: 'mnema:open-channel', channel_id: CHANNEL, channel_slug: 'lounge' },
    })
    const noSlug = { channel_id: CHANNEL, channel_slug: null, message_id: null }
    expect(openTarget(noSlug)).toEqual({
      url: `/v/${CHANNEL}`,
      message: { type: 'mnema:open-channel', channel_id: CHANNEL, channel_slug: null },
    })
    const open = client('visible')
    const { scope: s } = scope({ windows: [open], waiting: 0 })
    await onNotificationClick(s, click(withSlug))
    expect(open.focus).toHaveBeenCalled()
    expect(open.postMessage).toHaveBeenCalledWith({ type: 'mnema:open-channel', channel_id: CHANNEL, channel_slug: 'lounge' })
    const closed = scope({ windows: [], waiting: 0 })
    await onNotificationClick(closed.scope, click(withSlug))
    expect(closed.scope.clients.openWindow).toHaveBeenCalledWith('/v/lounge')
  })

  it('focuses the app on screen and tells it which message to show', async () => {
    const hidden = client('hidden')
    const shown = client('visible')
    const { scope: s } = scope({ windows: [hidden, shown], waiting: 0 })
    const e = click({ channel_id: CHANNEL, message_id: MESSAGE, parent_id: null })
    await onNotificationClick(s, e)
    expect(e.notification.close).toHaveBeenCalled()
    expect(shown.focus).toHaveBeenCalled()
    expect(shown.postMessage).toHaveBeenCalledWith({ type: 'mnema:open-message', channel_id: CHANNEL, message_id: MESSAGE, parent_id: null })
    expect(hidden.postMessage).not.toHaveBeenCalled()
  })

  it('falls back to the first open window when none is on screen', async () => {
    const only = client('hidden')
    const { scope: s } = scope({ windows: [only] })
    await onNotificationClick(s, click({ channel_id: CHANNEL, message_id: MESSAGE }))
    expect(only.focus).toHaveBeenCalled()
  })

  it('opens the app at the message when it is closed', async () => {
    const { scope: s } = scope({ windows: [] })
    await onNotificationClick(s, click({ channel_id: CHANNEL, message_id: MESSAGE, parent_id: ROOT }))
    expect(s.clients.openWindow).toHaveBeenCalledWith(`/c/${CHANNEL}/m/${ROOT}`)
  })

  it('only focuses for a test notification', async () => {
    const win = client('visible')
    const { scope: s } = scope({ windows: [win] })
    await onNotificationClick(s, click({ channel_id: null, message_id: null, parent_id: null }))
    expect(win.focus).toHaveBeenCalled()
    expect(win.postMessage).not.toHaveBeenCalled()
  })
})

describe('the browser replaces the subscription', () => {
  it('subscribes the same way again and tells the server', async () => {
    const { scope: s, subscribe, fetch } = scope()
    const options = { userVisibleOnly: true, applicationServerKey: new Uint8Array([1, 2, 3]) }
    await onSubscriptionChange(s, { oldSubscription: { options }, waitUntil: vi.fn() })
    expect(subscribe).toHaveBeenCalledWith(options)
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/push/subscriptions')
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' })
    expect(JSON.parse(String(init.body))).toEqual({ endpoint: 'https://push.example/new', p256dh: 'PUB', auth: 'SECRET', label: '' })
  })

  it.each<[string, Note]>([['nobody is signed in', { id: null, push: false }], ['who is signed in has no push here', { id: OTHER, push: false }], ['it cannot be told', null]])('leaves it when %s: the server would file it under them', async (_who, note) => {
    const { scope: s, subscribe, fetch } = scope({ note })
    await onSubscriptionChange(s, { oldSubscription: { options: {} }, waitUntil: vi.fn() })
    expect(subscribe).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('fails loudly when the server refuses the new subscription', async () => {
    const { scope: s, fetch } = scope()
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await expect(onSubscriptionChange(s, { oldSubscription: { options: {} }, waitUntil: vi.fn() })).rejects.toThrow('401')
  })

  it('does nothing without an old subscription to copy, or without keys', async () => {
    const { scope: s, subscribe, fetch } = scope()
    await onSubscriptionChange(s, { oldSubscription: null, waitUntil: vi.fn() })
    expect(subscribe).not.toHaveBeenCalled()
    subscribe.mockResolvedValueOnce({ toJSON: () => ({ endpoint: 'https://push.example/x', keys: { p256dh: '', auth: '' } }) })
    await onSubscriptionChange(s, { oldSubscription: { options: {} }, waitUntil: vi.fn() })
    expect(fetch).not.toHaveBeenCalled()
  })
})
