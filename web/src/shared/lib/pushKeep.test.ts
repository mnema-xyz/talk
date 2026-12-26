import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ENDPOINT = 'https://push.example.com/abc'

// The server and the browser as far as push goes; each test says what they hold.
const world = vi.hoisted(() => ({
  serverKnows: false,
  serverDown: false,
  posts: 0,
  postAnswer: null as null | Promise<void>,
  fingerprint: '',
}))
vi.mock('./api', () => ({
  api: vi.fn(async (path: string, options: { method?: string, decode?: (v: unknown) => unknown } = {}) => {
    const device = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', label: 'x', fingerprint: world.fingerprint, created_at: '2026-10-22T10:00:00Z', last_success_at: null }
    if (world.serverDown) throw new Error('offline')
    if (path === '/api/push/config') return options.decode?.({ enabled: true, public_key: 'AQID', preview_allowed: true, preview: true, max_devices: 10 })
    if (options.method === 'POST') { world.posts++; world.serverKnows = true; await world.postAnswer; return options.decode?.(device) }
    return options.decode?.({ subscriptions: world.serverKnows ? [device] : [] })
  }),
}))
vi.mock('./pwa', () => ({ serviceWorkerAllowed: () => true, isIosDevice: () => false, isStandalone: () => false }))

import { forgetPushSession, keepPush, pushMissing, savePushChoice, turnPushOn } from './pushKeep'
import { endpointFingerprint, pushOnThisDevice } from './webPush'
import { readDeviceAccount } from './deviceAccount'
import { MemoryCaches } from '../../sw/cacheStorage.fixture'

const subscription = {
  unsubscribe: vi.fn(async () => { inBrowser = null; world.serverKnows = false; return true }), // the server hears it from the push service
  endpoint: ENDPOINT,
  options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
  toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'PUB', auth: 'SEC' } }),
}
let inBrowser: typeof subscription | null
let permission: NotificationPermission
let subscribe: ReturnType<typeof vi.fn>
let signedIn: string | null
let onShow: Array<{ close: ReturnType<typeof vi.fn> }>
const note = () => readDeviceAccount(caches)

const look = (accountId: string, isNew: boolean) => {
  signedIn = accountId
  return keepPush({ accountId, isNew, isCurrent: () => signedIn === accountId })
}

beforeEach(async () => {
  localStorage.clear()
  Object.assign(world, { serverKnows: false, serverDown: false, posts: 0, postAnswer: null, fingerprint: await endpointFingerprint(ENDPOINT) })
  inBrowser = subscription
  permission = 'granted'
  subscription.unsubscribe.mockClear()
  subscribe = vi.fn(async () => { inBrowser = subscription; return subscription })
  vi.stubGlobal('navigator', { serviceWorker: {
    getRegistration: async () => ({}),
    ready: Promise.resolve({ pushManager: { getSubscription: async () => inBrowser, subscribe }, getNotifications: async () => onShow }),
  } })
  vi.stubGlobal('caches', new MemoryCaches().asStorage())
  onShow = [{ close: vi.fn() }]
  const notification = { get permission() { return permission }, requestPermission: vi.fn(async () => permission) }
  vi.stubGlobal('Notification', notification)
  Object.assign(window, { PushManager: class {}, Notification: notification })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(async () => {
  await forgetPushSession()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, 'PushManager')
})

describe('a member who turned push on for this device', () => {
  beforeEach(() => savePushChoice('me', 'on'))

  it('has it again after signing in or changing the password', async () => {
    await look('me', true)
    expect(world.posts).toBe(1)
    expect(pushOnThisDevice.value).toBe(true)
  })

  it('has it again when the app opens and the browser lost its subscription', async () => {
    inBrowser = null
    await look('me', false)
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(world.posts).toBe(1)
  })

  it('has it again on a page that asks before its worker is installed', async () => {
    let installed = false
    const pushManager = { getSubscription: async () => inBrowser, subscribe }
    vi.stubGlobal('navigator', { serviceWorker: {
      getRegistration: async () => installed ? {} : undefined,
      ready: new Promise(resolve => setTimeout(() => { installed = true; resolve({ pushManager }) }, 20)),
    } })
    await look('me', true)
    expect(world.posts).toBe(1)
  })

  it('keeps it off in the same session after taking this device off the list elsewhere', async () => {
    await look('me', false)
    expect(world.posts).toBe(0)
    expect(pushOnThisDevice.value).toBe(false)
  })

  it('does not get it without the browser\'s permission', async () => {
    for (permission of ['denied', 'default'] as const) await look('me', true)
    expect(world.posts).toBe(0)
  })

  it('gets nothing when signing out while the push service is still answering', async () => {
    inBrowser = null
    let answer: () => void = () => {}
    subscribe.mockReturnValueOnce(new Promise(resolve => { answer = () => resolve(subscription) }))
    const looking = look('me', true)
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalled())
    signedIn = 'other'
    answer()
    await looking
    expect(world.posts).toBe(0)
    expect(pushOnThisDevice.value).toBe(false)
  })

  it('gets nothing when turning it off while the push service is still answering', async () => {
    inBrowser = null
    let answer: () => void = () => {}
    subscribe.mockReturnValueOnce(new Promise(resolve => { answer = () => resolve(subscription) }))
    const looking = look('me', true)
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalled())
    savePushChoice('me', 'off')
    answer()
    await looking
    expect(world.posts).toBe(0)
  })

  it('stays without it, quietly, when the server or the push service fails', async () => {
    inBrowser = null
    subscribe.mockRejectedValueOnce(new Error('push service'))
    await look('me', true)
    expect(pushOnThisDevice.value).toBe(false)
    world.serverDown = true
    await look('me', true)
    expect(world.posts).toBe(0)
  })
})

describe('who does not get push back', () => {
  it('another account on the same browser', async () => {
    savePushChoice('me', 'on')
    inBrowser = null
    await look('other', true)
    expect(subscribe).not.toHaveBeenCalled()
    expect(world.posts).toBe(0)
  })

  it('a member who turned it off here, or never turned it on', async () => {
    inBrowser = null
    await look('never-asked', true)
    savePushChoice('me', 'off')
    await look('me', true)
    await look('me', false)
    expect(world.posts).toBe(0)
  })

  it('anybody whose browser cannot remember a choice', async () => {
    const blocked = () => { throw new Error('blocked') }
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked })
    savePushChoice('me', 'on')
    await look('me', true)
    expect(world.posts).toBe(0)
  })
})

it('a device turned on before this was remembered has it back after the next sign-in', async () => {
  world.serverKnows = true
  await look('me', false)
  expect(pushOnThisDevice.value).toBe(true)
  world.serverKnows = false // the session ended
  await look('me', true)
  expect(world.posts).toBe(1)
})

describe('telling a member that this device gets no push', () => {
  it('who allowed notifications and never had it, until they turn it on, say no or sign out', async () => {
    inBrowser = null
    for (const [account, end] of [['me', () => savePushChoice('me', 'off')], ['you', () => forgetPushSession()]] as const) {
      await look(account, false)
      expect(pushMissing.value).toBe(true)
      end()
      expect(pushMissing.value).toBe(false)
    }
    await look('me', true)
    expect(pushMissing.value).toBe(false) // "off" is for good
  })

  it('whose push could not be turned on again', async () => {
    savePushChoice('me', 'on')
    inBrowser = null
    subscribe.mockRejectedValueOnce(new Error('push service'))
    await look('me', true)
    expect(pushMissing.value).toBe(true)
    await look('me', false)
    expect([pushMissing.value, pushOnThisDevice.value]).toEqual([false, true])
  })

  it('but not one whose browser forbids it, or while the server does not answer', async () => {
    permission = 'denied'
    await look('me', false)
    expect(pushMissing.value).toBe(false)
    permission = 'granted'
    world.serverDown = true
    await look('me', false)
    expect(pushMissing.value).toBe(false)
  })
})

describe('what the service worker is told', () => {
  it('who is signed in and whether push is on for them, before the server hears of the device', async () => {
    let atPost: unknown
    savePushChoice('me', 'on')
    inBrowser = null
    subscribe.mockImplementationOnce(async () => { atPost = await note(); inBrowser = subscription; return subscription })
    await look('me', true)
    expect(atPost).toEqual({ id: 'me', push: true })
    savePushChoice('me', 'off')
    savePushChoice('somebody-else', 'on') // a tab left open with an earlier account
    await vi.waitFor(async () => expect(await note()).toEqual({ id: 'me', push: false }))
  })

  it('that nobody is, at a sign-out and when the page opens signed out; what is on show goes', async () => {
    await look('me', false)
    expect(onShow[0]?.close).not.toHaveBeenCalled()
    await forgetPushSession('me')
    expect(await note()).toEqual({ id: null, push: false })
    expect(onShow[0]?.close).toHaveBeenCalledTimes(1)
    await look('me', false)
    await forgetPushSession()
    expect(await note()).toEqual({ id: null, push: false })
  })

  it('not that nobody is, when another tab has signed somebody else in meanwhile', async () => {
    await look('next', false)
    onShow = [{ close: vi.fn() }]
    await forgetPushSession('me')
    expect(await note()).toMatchObject({ id: 'next' })
    expect(onShow[0]?.close).not.toHaveBeenCalled()
  })

  it('of a new account in place of another, whose notifications go', async () => {
    await look('me', false)
    await look('next', true)
    expect(await note()).toEqual({ id: 'next', push: false })
    expect(onShow[0]?.close).toHaveBeenCalledTimes(1)
  })
})

describe('a push service or server that answers late', () => {
  const config = { enabled: true, public_key: 'AQID', preview_allowed: true, preview: true, max_devices: 10 }
  const turnOn = () => turnPushOn(config, 'me', () => true)
  const chosen = () => localStorage.getItem('mnema.push.me')
  /** A promise and the hand that settles it. */
  function later<T>() {
    let settle: (value: T) => void = () => {}
    return { answer: new Promise<T>(resolve => { settle = resolve }), settle: (value: T) => settle(value) }
  }
  beforeEach(() => {
    inBrowser = null
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('does not turn push on once the member was told that it failed and said "not now"', async () => {
    for (const where of ['push service', 'server'] as const) {
      const late = later<void>()
      if (where === 'server') world.postAnswer = late.answer
      else subscribe.mockImplementationOnce(async () => { await late.answer; inBrowser = subscription; return subscription })
      const told = expect(turnOn(), where).rejects.toThrow('too long')
      await vi.advanceTimersByTimeAsync(21_000)
      await told
      savePushChoice('me', 'off')
      late.settle()
      await vi.advanceTimersByTimeAsync(100)
      expect([world.serverKnows, inBrowser, pushOnThisDevice.value, chosen()], where).toEqual([false, null, false, 'off'])
      world.postAnswer = null
    }
  })

  it('stays off after the member was told that it failed', async () => {
    const late = later<void>()
    subscribe.mockImplementationOnce(async () => { await late.answer; inBrowser = subscription; return subscription })
    const told = expect(turnOn()).rejects.toThrow('too long')
    await vi.advanceTimersByTimeAsync(21_000)
    await told
    late.settle()
    await vi.advanceTimersByTimeAsync(100)
    expect([world.posts, inBrowser]).toEqual([0, null])
  })

  it('does not turn push on against a "not now" given while it is still at it', async () => {
    const late = later<void>()
    world.postAnswer = late.answer
    const result = turnOn()
    await vi.advanceTimersByTimeAsync(1000)
    expect(world.posts).toBe(1)
    savePushChoice('me', 'off')
    late.settle()
    expect(await result).toBeNull()
    expect([world.serverKnows, pushOnThisDevice.value, chosen()]).toEqual([false, false, 'off'])
  })

  it('leaves push alone that a second try has turned on', async () => {
    const late = later<void>()
    world.postAnswer = late.answer
    const told = expect(turnOn()).rejects.toThrow('too long')
    await vi.advanceTimersByTimeAsync(21_000)
    await told
    world.postAnswer = null
    expect(await turnOn()).toBe('enabled')
    late.settle()
    await vi.advanceTimersByTimeAsync(100)
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
    expect([world.serverKnows, pushOnThisDevice.value, chosen()]).toEqual([true, true, 'on'])
  })

  it('an earlier "off" does not stand against a new yes', async () => {
    savePushChoice('me', 'off')
    expect(await turnOn()).toBe('enabled')
    expect(chosen()).toBe('on')
  })
})

describe('a look at this device that is overtaken', () => {
  /** Holds back the next answer of the browser about its worker. */
  function slowBrowser() {
    let go: () => void = () => {}
    const held = new Promise<void>(resolve => { go = resolve })
    const sw = (navigator as unknown as { serviceWorker: { getRegistration: () => Promise<unknown> } }).serviceWorker
    const answer = sw.getRegistration
    sw.getRegistration = async () => { sw.getRegistration = answer; await held; return {} }
    return () => go()
  }

  it('says nothing about push for who has signed out meanwhile', async () => {
    world.serverKnows = true
    const go = slowBrowser()
    const looking = look('me', false)
    await new Promise(resolve => setTimeout(resolve, 5))
    signedIn = null
    pushOnThisDevice.value = false
    go()
    await looking
    expect(pushOnThisDevice.value).toBe(false)
  })

  it('leaves the word to the newer look', async () => {
    const go = slowBrowser() // the older look will find push off ...
    const older = look('me', false)
    await new Promise(resolve => setTimeout(resolve, 5))
    world.serverKnows = true
    await look('me', false) // ... the newer one has found it on
    world.serverKnows = false
    go()
    await older
    expect([pushOnThisDevice.value, pushMissing.value]).toEqual([true, false])
  })

  it('does not bring the bar for who has signed out while push was being turned on again', async () => {
    savePushChoice('me', 'on')
    inBrowser = null
    subscribe.mockImplementationOnce(async () => { signedIn = null; throw new Error('push service') })
    await look('me', true)
    expect(pushMissing.value).toBe(false)
  })
})

it('a remembered "off" stays "off" although the server still has the device', async () => {
  savePushChoice('me', 'off') // turned off while the server could not be told
  world.serverKnows = true
  await look('me', false)
  expect(localStorage.getItem('mnema.push.me')).toBe('off')
})

it('signing out ends "push is on here", so the page speaks for itself again', async () => {
  world.serverKnows = true
  await look('me', false)
  expect(pushOnThisDevice.value).toBe(true)
  await forgetPushSession('me')
  expect(pushOnThisDevice.value).toBe(false)
})

it('does not wait for ever for a worker that never starts', async () => {
  vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => undefined, ready: new Promise(() => {}) } })
  vi.useFakeTimers()
  try {
    const looking = look('me', false)
    await vi.advanceTimersByTimeAsync(6000)
    await looking
    expect(pushMissing.value).toBe(false)
  } finally { vi.useRealTimers() }
})
