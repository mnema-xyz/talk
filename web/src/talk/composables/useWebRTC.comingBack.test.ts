import { describe, it, expect, vi, afterEach } from 'vitest'
import { toRaw } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises } from '@vue/test-utils'
import { present } from '../../media-test.fixture'
import { userFixture, voiceUserFixture } from '../../test-fixtures.fixture'
import { useAuthStore } from '../../stores/auth'
import { pendingConfirm } from '../../shared/lib/confirm'
import { audioElements, grantMic, installHarness, micRequests, negotiate, remoteStreamFor, fakeTrack, setup } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()
afterEach(() => { pendingConfirm.value = null })

const me = userFixture()
const joins = (sent: { type: string }[]) => sent.filter(e => e.type === 'voice_join')

/** A page of the app in this browser, signed in; its socket is up and the Talk is in the channel list. */
function page(user = me) {
  const opened = setup()
  useAuthStore().user = user
  vi.spyOn(opened.chat, 'isVoiceChannel').mockReturnValue(true)
  return opened
}

/** The first tab: in the Talk, its microphone running. */
async function inTheTalk() {
  const tab = page()
  const join = tab.rtc.joinVoiceChannel('talk')
  await grantMic()
  await join
  return tab
}

type Loaded = 'this tab again' | 'another tab' | 'a duplicate of this tab'

/**
 * The page that loads next, with the storage the browser gives it: localStorage is everybody's, sessionStorage belongs
 * to the tab. A tab that loads again went away before; the tab of a second page stays, so nothing tells it to go.
 */
function load(what: Loaded, from: ReturnType<typeof page>, user = me) {
  if (what === 'this tab again') window.dispatchEvent(new Event('pagehide'))
  const session = what === 'another tab' ? [] : Object.entries({ ...sessionStorage })
  const local = Object.entries({ ...localStorage })
  // Both pages share this test's one module state: the first call is cleared away without its page noticing.
  from.rtc.leaveVoiceChannel()
  sessionStorage.clear()
  for (const [key, value] of session) sessionStorage.setItem(key, value)
  for (const [key, value] of local) localStorage.setItem(key, value)
  vi.mocked(navigator.mediaDevices.getUserMedia).mockClear()
  setActivePinia(createPinia())
  return page(user)
}

const holdDeviceListBack = () => vi.mocked(navigator.mediaDevices.enumerateDevices).mockReturnValue(new Promise(() => {}))

describe('a page that opens while another tab of the browser is in a Talk', () => {
  const browsers = [
    { name: 'the microphone allowed', question: false, listHeldBack: false },
    { name: 'the microphone allowed and the device list held back', question: false, listHeldBack: true },
    { name: 'the microphone question open', question: true, listHeldBack: false },
    { name: 'the microphone question open and the device list held back', question: true, listHeldBack: true },
  ]

  for (const kind of ['another tab', 'a duplicate of this tab'] as const) {
    it.each(browsers)(`stays out of it as ${kind}, with $name`, async ({ question, listHeldBack }) => {
      const first = await inTheTalk()
      vi.useFakeTimers()
      if (listHeldBack) holdDeviceListBack()
      const second = load(kind, first)
      const resumed = second.rtc.resumeVoiceSession()
      await vi.advanceTimersByTimeAsync(100)
      if (!question) micRequests.splice(0).forEach(grant => grant())
      await vi.advanceTimersByTimeAsync(120_000)
      expect(joins(second.sent)).toEqual([])
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
      expect(second.voice.currentChannelId).toBeNull()
      expect(await resumed).toBe(false)
    })
  }

  it('asks before it takes the call over', async () => {
    const second = load('another tab', await inTheTalk())
    await second.rtc.resumeVoiceSession()
    second.voice.channelUsers = { talk: { [me.id]: voiceUserFixture({ id: me.id }) } }
    void second.rtc.joinVoiceChannel('talk')
    await vi.waitFor(() => expect(pendingConfirm.value).not.toBeNull())
    expect(joins(second.sent)).toEqual([])
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
  })
})

/** The tab that was in the Talk loads again and is back in it. */
async function backAfterReload(first: ReturnType<typeof page>) {
  const tab = load('this tab again', first)
  const known = { muted: tab.voice.isMuted, deafened: tab.voice.isDeafened }
  const resumed = tab.rtc.resumeVoiceSession()
  await grantMic()
  expect(await resumed).toBe(true)
  const sentMic = present(present(toRaw(tab.voice.localAudioStream)).getAudioTracks()[0])
  return { ...tab, known, sentMic, muteStates: tab.sent.filter(e => e.type === 'voice_mute_state').map(e => e.payload) }
}

describe('a tab that loads again while it is in a Talk', () => {
  it('comes back with its microphone open when it was open', async () => {
    const tab = await backAfterReload(await inTheTalk())
    expect(joins(tab.sent)).toHaveLength(1)
    expect(tab.sentMic.enabled).toBe(true)
    expect(tab.muteStates).toEqual([{ muted: false, deafened: false }])
  })

  it('comes back muted when it was muted, before it asks for the microphone', async () => {
    const first = await inTheTalk()
    first.voice.toggleMute()
    const tab = await backAfterReload(first)
    expect(tab.known).toEqual({ muted: true, deafened: false })
    expect(tab.sentMic.enabled).toBe(false)
    expect(tab.muteStates).toEqual([{ muted: true, deafened: false }])
  })

  it('comes back deaf when it was deaf, and plays nobody', async () => {
    const first = await inTheTalk()
    first.voice.toggleDeafen()
    const tab = await backAfterReload(first)
    expect(tab.known).toEqual({ muted: true, deafened: true })
    expect(tab.sentMic.enabled).toBe(false)
    expect(tab.muteStates).toEqual([{ muted: true, deafened: true }])
    const pc = await negotiate()
    present(pc.ontrack)({ track: fakeTrack(), streams: [remoteStreamFor('alice')] })
    await flushPromises()
    expect(present(audioElements.at(-1)).volume).toBe(0)
  })

  it('stays muted when the member joins by hand before the page came back by itself', async () => {
    const first = await inTheTalk()
    first.voice.toggleMute()
    const tab = load('this tab again', first)
    const join = tab.rtc.joinVoiceChannel('talk')
    await grantMic()
    await join
    expect(present(present(toRaw(tab.voice.localAudioStream)).getAudioTracks()[0]).enabled).toBe(false)
  })

  it('keeps the mute over a second reload', async () => {
    const first = await inTheTalk()
    first.voice.toggleMute()
    const tab = await backAfterReload(await backAfterReload(first))
    expect(tab.sentMic.enabled).toBe(false)
  })

  it('does not bring another account into the Talk', async () => {
    const first = await inTheTalk()
    const tab = load('this tab again', first, userFixture({ id: 'someone-else' }))
    expect(await tab.rtc.resumeVoiceSession()).toBe(false)
    expect(joins(tab.sent)).toEqual([])
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
  })

  it('does not come back after a leave', async () => {
    const first = await inTheTalk()
    first.rtc.leaveVoiceChannel()
    const tab = load('this tab again', first)
    expect(await tab.rtc.resumeVoiceSession()).toBe(false)
    expect(joins(tab.sent)).toEqual([])
  })
})

const sentMicOf = (tab: ReturnType<typeof page>) => present(present(toRaw(tab.voice.localAudioStream)).getAudioTracks()[0])

describe('a tab that was closed during a call and is opened again', () => {
  /** The first tab closes, the member goes on in a second one, and what the first tab had kept is what it opens with. */
  async function memberWentOn(then: (second: ReturnType<typeof page>) => void) {
    const first = await inTheTalk()
    window.dispatchEvent(new Event('pagehide'))
    const kept = Object.entries({ ...sessionStorage })
    const second = load('another tab', first)
    const join = second.rtc.joinVoiceChannel('talk')
    await grantMic()
    await join
    then(second)
    const reopened = load('another tab', second)
    for (const [key, value] of kept) sessionStorage.setItem(key, value)
    return reopened
  }

  it('leaves the call in the tab the member went on in, and asks before it takes it over', async () => {
    const reopened = await memberWentOn(second => second.voice.toggleMute())
    expect(await reopened.rtc.resumeVoiceSession()).toBe(false)
    expect(joins(reopened.sent)).toEqual([])
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
    reopened.voice.channelUsers = { talk: { [me.id]: voiceUserFixture({ id: me.id }) } }
    void reopened.rtc.joinVoiceChannel('talk')
    await vi.waitFor(() => expect(pendingConfirm.value).not.toBeNull())
    expect(joins(reopened.sent)).toEqual([])
  })

  it('does not go back into a Talk the member has left in another tab', async () => {
    const reopened = await memberWentOn(second => second.rtc.leaveVoiceChannel())
    expect(await reopened.rtc.resumeVoiceSession()).toBe(false)
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
  })
})

describe('a tab that came back from the back/forward cache and then crashed', () => {
  it('does not come back with the choice from before', async () => {
    const first = await inTheTalk()
    window.dispatchEvent(new Event('pagehide'))
    window.dispatchEvent(new Event('pageshow'))
    first.voice.toggleMute()
    // A crash tells the page nothing, so the next one finds the storage as it was.
    const next = load('a duplicate of this tab', first)
    expect(await next.rtc.resumeVoiceSession()).toBe(false)
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
  })
})

describe('push to talk', () => {
  async function inTheTalkWithPushToTalk() {
    const tab = page()
    tab.voice.inputMode = 'ptt'
    const join = tab.rtc.joinVoiceChannel('talk')
    await grantMic()
    await join
    return tab
  }

  it('joins with the microphone closed until the key is held', async () => {
    const tab = await inTheTalkWithPushToTalk()
    expect(sentMicOf(tab).enabled).toBe(false)
  })

  it('stays closed when the member only takes the mute away', async () => {
    const tab = await inTheTalkWithPushToTalk()
    tab.voice.toggleMute()
    tab.voice.toggleMute()
    expect(tab.voice.isMuted).toBe(false)
    expect(sentMicOf(tab).enabled).toBe(false)
  })

  it('opens at once when the member unmutes with the key held', async () => {
    const tab = await inTheTalkWithPushToTalk()
    tab.voice.toggleMute()
    tab.voice.isPttPressed = true
    tab.voice.toggleMute()
    expect(sentMicOf(tab).enabled).toBe(true)
  })
})
