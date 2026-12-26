import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const push = vi.hoisted(() => ({
  availability: 'ready' as 'ready' | 'needs-install' | 'unsupported',
  enable: vi.fn(async (_config?: unknown, _wanted?: () => boolean): Promise<string> => 'enabled'),
  config: vi.fn(async () => ({ enabled: true, public_key: 'AQID' })),
  state: vi.fn(async (): Promise<unknown> => null),
}))
vi.mock('../lib/webPush', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/webPush')>()),
  pushAvailability: () => push.availability,
  enablePush: push.enable,
  loadConfig: push.config,
  readPushState: push.state,
  workerStarted: async () => {},
}))

import { useNotificationConsent } from './useNotificationConsent'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useToastStore } from '../../stores/toast'
import { ApiError } from '../lib/api'
import { pushMissing } from '../lib/pushKeep'
import { applyPushConfig } from '../lib/notifyPreview'
import { setLocale } from '../../i18n'
import { userFixture } from '../../test-fixtures.fixture'

const toasts = () => useToastStore().toasts.map(x => x.text)
const browserAnswers = (answer: 'granted' | 'denied' | 'default') =>
  vi.spyOn(useChatStore(), 'requestNotificationPermission').mockResolvedValue(answer)
const operator = (enabled: boolean) => applyPushConfig({ enabled, preview: true, preview_allowed: true })

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  localStorage.clear()
  useAuthStore().user = userFixture({ id: 'me' })
  push.availability = 'ready'
  push.enable.mockReset().mockResolvedValue('enabled')
  push.config.mockReset().mockResolvedValue({ enabled: true, public_key: 'AQID' })
  operator(true)
})

describe('saying yes to notifications', () => {
  it('turns push on for this device with the same yes', async () => {
    browserAnswers('granted')
    const consent = useNotificationConsent()
    expect(consent.withPush.value).toBe(true)
    expect(await consent.ask()).toBe('granted')
    await flushPromises()
    expect(push.enable).toHaveBeenCalledTimes(1)
    expect(toasts()).toEqual(['Push notifications are on for this device.'])
    expect(localStorage.getItem('mnema.push.me')).toBe('on')
  })

  it('registers nothing and says nothing for an account that signed out meanwhile', async () => {
    browserAnswers('granted')
    push.enable.mockImplementationOnce(async (_config?: unknown, wanted?: () => boolean) => {
      useAuthStore().user = null
      return wanted?.() ? 'enabled' : 'unavailable'
    })
    await useNotificationConsent().ask()
    await flushPromises()
    expect(toasts()).toEqual([])
    expect(localStorage.length).toBe(0)
  })

  it.each(['denied', 'default'] as const)('leaves push off when the browser says %s', async answer => {
    browserAnswers(answer)
    expect(await useNotificationConsent().ask()).toBe(answer)
    await flushPromises()
    expect(push.enable).not.toHaveBeenCalled()
  })

  it('promises and registers nothing where push is not to be had', async () => {
    browserAnswers('granted')
    push.availability = 'unsupported'
    await useNotificationConsent().ask()
    push.availability = 'ready'
    operator(false)
    const consent = useNotificationConsent()
    expect(consent.withPush.value).toBe(false)
    await consent.ask()
    await flushPromises()
    expect(push.enable).not.toHaveBeenCalled()
    expect(toasts()).toEqual(['Notifications are enabled.', 'Notifications are enabled.'])
  })

  it('answers at once, however long the push service takes, and registers once', async () => {
    browserAnswers('granted')
    let finish: (result: string) => void = () => {}
    push.enable.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const consent = useNotificationConsent()
    expect(await consent.ask()).toBe('granted')
    await consent.ask()
    await flushPromises()
    expect(consent.turningOn.value).toBe(true)
    expect(push.enable).toHaveBeenCalledTimes(1)
    finish('enabled')
    await flushPromises()
    expect(consent.turningOn.value).toBe(false)
  })

  it('says so when push could not be turned on, and can try again', async () => {
    browserAnswers('granted')
    const consent = useNotificationConsent()
    push.enable.mockRejectedValueOnce(new DOMException('Registration failed - push service error', 'AbortError'))
      .mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'An account can use push on at most 10 devices.')).mockResolvedValueOnce('unavailable').mockResolvedValueOnce('denied')
    for (let i = 0; i < 4; i++) await consent.turnPushOn()
    expect(toasts()).toEqual([
      'Couldn’t turn on push notifications. Try again.', // not the browser's own words
      'An account can use push on at most 10 devices.',
      'Push notifications are not available here.',
      'Notifications are blocked in the browser.',
    ])
    await consent.turnPushOn()
    expect(toasts().at(-1)).toBe('Push notifications are on for this device.')
  })

  it('looks again after a failure, so the member is told that push is missing', async () => {
    push.enable.mockRejectedValueOnce(new Error('push service'))
    push.state.mockResolvedValueOnce({ registered: false, subscribed: false })
    await useNotificationConsent().turnPushOn()
    await vi.waitFor(() => expect(pushMissing.value).toBe(true))
  })

  it('gives up on a server that does not say how to register', async () => {
    push.config.mockReturnValueOnce(new Promise(() => {}))
    vi.useFakeTimers()
    try {
      const consent = useNotificationConsent()
      const trying = consent.turnPushOn()
      await vi.advanceTimersByTimeAsync(11_000)
      await trying
      expect(toasts()).toEqual(['Couldn’t turn on push notifications. Try again.'])
      expect(consent.turningOn.value).toBe(false)
    } finally { vi.useRealTimers() }
  })
})
