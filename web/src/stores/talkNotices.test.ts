import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { channelFixture, fixtureId, userFixture } from '../test-fixtures.fixture'
import { useAuthStore } from './auth'
import { useServerFeaturesStore } from './serverFeatures'
import { browserTimeZone, formatQuietTime, parseQuietTime, useTalkNoticesStore } from './talkNotices'

const apiMock = vi.hoisted(() => vi.fn())
vi.mock('../shared/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('../shared/lib/api')>()
  return { ...actual, api: apiMock }
})

const TALK_A = fixtureId(101)
const TALK_B = fixtureId(102)

function setupMember(features: string[] = ['talks.notice'], extra: { is_guest?: boolean; is_bot?: boolean } = {}) {
  setActivePinia(createPinia())
  useServerFeaturesStore().list = features
  useAuthStore().user = Object.assign(userFixture({ id: fixtureId(1), username: 'anna' }), extra)
  return useTalkNoticesStore()
}

beforeEach(() => {
  localStorage.clear()
  apiMock.mockReset()
})

afterEach(() => vi.restoreAllMocks())

describe('quiet hours time helpers', () => {
  it('formats minutes after midnight as HH:MM', () => {
    expect(formatQuietTime(0)).toBe('00:00')
    expect(formatQuietTime(540)).toBe('09:00')
    expect(formatQuietTime(1380)).toBe('23:00')
    expect(formatQuietTime(1439)).toBe('23:59')
  })

  it('parses valid HH:MM strings and rejects malformed or out-of-range values', () => {
    expect(parseQuietTime('23:00')).toBe(1380)
    expect(parseQuietTime('9:05')).toBe(545)
    expect(parseQuietTime(' 00:00 ')).toBe(0)
    for (const bad of ['', '24:00', '12:60', '23:5', 'abc', '-1:00']) {
      expect(parseQuietTime(bad)).toBeNull()
    }
  })

  it('returns an IANA time zone or UTC fallback', () => {
    expect(browserTimeZone().length).toBeGreaterThan(0)
  })
})

describe('useTalkNoticesStore', () => {
  it('stays inert while talks.notice is shut, or for guests and bots', async () => {
    for (const store of [
      setupMember([]),
      setupMember(['talks.notice'], { is_guest: true }),
      setupMember(['talks.notice'], { is_bot: true }),
    ]) {
      const talk = channelFixture({ id: TALK_A, type: 'voice' })
      expect(store.eligible).toBe(false)
      expect(store.canBellChannel(talk)).toBe(false)
      expect(store.needsJoinNotice(talk)).toBe(false)
      expect(await store.load()).toBe(false)
      store.togglePanel(TALK_A)
      store.openPanel(TALK_A)
      store.offerFor(TALK_A)
      await store.setBell(TALK_A, true)
      await store.setMayBeNamed(false)
      await store.setQuietHours(1320, 480)
      expect(store.panelOpenFor).toBeNull()
      expect(store.offerChannelId).toBeNull()
      expect(apiMock).not.toHaveBeenCalled()
    }
  })

  it('only allows bells on permanent Talks and lobbies, not temporary or DM Talks', () => {
    const store = setupMember()
    expect(store.canBellChannel(channelFixture({ id: TALK_A, type: 'voice' }))).toBe(true)
    expect(store.canBellChannel(channelFixture({ id: TALK_A, type: 'voice', is_lobby: true }))).toBe(true)
    expect(store.canBellChannel(channelFixture({ id: TALK_A, type: 'voice', is_temp: true }))).toBe(false)
    expect(store.canBellChannel(channelFixture({ id: TALK_A, type: 'text' }))).toBe(false)
    expect(store.canBellChannel(null)).toBe(false)
  })

  it('loads settings once, dedupes concurrent calls, and saves bells, switch and quiet hours', async () => {
    const store = setupMember()
    apiMock.mockResolvedValueOnce({ may_be_named: false, quiet_from: 1320, quiet_to: 480, bells: [TALK_A] })
    const [a, b] = await Promise.all([store.load(), store.load()])
    expect(a && b).toBe(true)
    expect(apiMock).toHaveBeenCalledTimes(1)
    expect(store.mayBeNamed).toBe(false)
    expect(store.quietFrom).toBe(1320)
    expect(store.quietTo).toBe(480)
    expect(store.isBelled(TALK_A)).toBe(true)

    apiMock.mockResolvedValue(undefined)
    store.offerFor(TALK_B)
    expect(store.offerChannelId).toBe(TALK_B)
    await store.setBell(TALK_B, true)
    expect(store.isBelled(TALK_B)).toBe(true)
    expect(store.offerChannelId).toBeNull()
    expect(apiMock).toHaveBeenLastCalledWith(`/api/channels/${TALK_B}/talk-notice`, {
      method: 'PUT',
      json: { time_zone: expect.any(String) },
    })

    await store.setBell(TALK_A, false)
    expect(store.isBelled(TALK_A)).toBe(false)
    expect(apiMock).toHaveBeenLastCalledWith(`/api/channels/${TALK_A}/talk-notice`, { method: 'DELETE' })

    await store.setMayBeNamed(true)
    expect(store.mayBeNamed).toBe(true)
    expect(apiMock).toHaveBeenLastCalledWith('/api/me/talk-notices', { method: 'PUT', json: { may_be_named: true } })

    await store.setQuietHours(1260, 420)
    expect(store.quietFrom).toBe(1260)
    expect(store.quietTo).toBe(420)
    expect(apiMock).toHaveBeenLastCalledWith('/api/me/talk-notices', {
      method: 'PUT',
      json: { quiet_from: 1260, quiet_to: 420, time_zone: expect.any(String) },
    })
  })

  it('remembers first-join acknowledgement per account and resets state on sign-out', async () => {
    const store = setupMember()
    const talk = channelFixture({ id: TALK_A, type: 'voice' })
    expect(store.needsJoinNotice(talk)).toBe(true)
    store.acknowledgeJoinNotice()
    expect(store.needsJoinNotice(talk)).toBe(false)

    store.openPanel(TALK_A)
    expect(store.panelOpenFor).toBe(TALK_A)
    store.closePanel()
    expect(store.panelOpenFor).toBeNull()

    useAuthStore().user = userFixture({ id: fixtureId(2), username: 'ben' })
    await nextTick()
    expect(store.loaded).toBe(false)
    expect(store.needsJoinNotice(talk)).toBe(true)
  })
})

// A GET whose answer the test hands out when it likes.
function heldAnswer() {
  let answer!: (data: unknown) => void
  const held = new Promise(resolve => { answer = resolve })
  return { held, answer }
}

const settings = (bells: string[], mayBeNamed = true) => ({ may_be_named: mayBeNamed, quiet_from: 1200, quiet_to: 360, bells })

describe('an answer still under way', () => {
  it.each([
    ['the bell', (store: ReturnType<typeof useTalkNoticesStore>) => store.setBell(TALK_A, true)],
    ['being named', (store: ReturnType<typeof useTalkNoticesStore>) => store.setMayBeNamed(false)],
    ['the quiet hours', (store: ReturnType<typeof useTalkNoticesStore>) => store.setQuietHours(1200, 360)],
  ])('does not undo a newer change of %s: the settings are asked for again', async (_, change) => {
    const store = setupMember()
    const old = heldAnswer()
    apiMock.mockReturnValueOnce(old.held).mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(settings([TALK_A], false))
    const loading = store.load()
    await change(store)
    old.answer({ may_be_named: true, quiet_from: 1380, quiet_to: 540, bells: [] })
    expect(await loading).toBe(true)
    expect(store.isBelled(TALK_A)).toBe(true)
    expect(store.mayBeNamed).toBe(false)
    expect(store.quietFrom).toBe(1200)
    expect(store.loading).toBe(false)
  })

  it('keeps both of two changes that overlap', async () => {
    const store = setupMember()
    apiMock.mockResolvedValue(undefined)
    await Promise.all([store.setBell(TALK_A, true), store.setBell(TALK_B, true)])
    expect(store.bells).toEqual([TALK_A, TALK_B])
  })

  it.each([
    ['signing out', null],
    ['a change of the account', userFixture({ id: fixtureId(2), username: 'ben' })],
  ])('is dropped after %s, and the next account asks for its own', async (_, next) => {
    const store = setupMember()
    const old = heldAnswer()
    apiMock.mockReturnValueOnce(old.held)
    const loading = store.load()
    useAuthStore().user = next
    await nextTick()
    old.answer(settings([TALK_A], false))
    expect(await loading).toBe(false)
    expect(store.loaded).toBe(false)
    expect(store.bells).toEqual([])
    expect(store.mayBeNamed).toBe(true)
    expect(store.quietFrom).toBe(1380)
  })

  it.each([
    ['the bell on', (store: ReturnType<typeof useTalkNoticesStore>) => store.setBell(TALK_A, true)],
    ['being named', (store: ReturnType<typeof useTalkNoticesStore>) => store.setMayBeNamed(false)],
    ['the quiet hours', (store: ReturnType<typeof useTalkNoticesStore>) => store.setQuietHours(1200, 360)],
  ])('to saving %s does not reach the next account', async (_, change) => {
    const store = setupMember()
    const old = heldAnswer()
    apiMock.mockReturnValueOnce(old.held)
    const saving = change(store)
    useAuthStore().user = userFixture({ id: fixtureId(2), username: 'ben' })
    await nextTick()
    old.answer(undefined)
    await saving
    expect(store.bells).toEqual([])
    expect(store.mayBeNamed).toBe(true)
    expect(store.quietFrom).toBe(1380)
  })

  it('does not end the loading of the next account', async () => {
    const store = setupMember()
    const old = heldAnswer()
    const own = heldAnswer()
    apiMock.mockReturnValueOnce(old.held).mockReturnValueOnce(own.held)
    const first = store.load()
    useAuthStore().user = userFixture({ id: fixtureId(2), username: 'ben' })
    await nextTick()
    const second = store.load()
    old.answer(settings([TALK_A]))
    await first
    expect(store.loading).toBe(true)
    own.answer(settings([TALK_B]))
    await second
    expect(store.bells).toEqual([TALK_B])
    expect(store.loading).toBe(false)
  })

  it('offers no bell before the settings are known', async () => {
    const store = setupMember()
    store.offerFor(TALK_A)
    expect(store.offerChannelId).toBeNull()
    apiMock.mockRejectedValueOnce(new Error('offline'))
    await expect(store.load()).rejects.toThrow('offline')
    store.offerFor(TALK_A)
    expect(store.offerChannelId).toBeNull()
  })
})
