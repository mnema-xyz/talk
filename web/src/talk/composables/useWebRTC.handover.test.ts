import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref, toRaw } from 'vue'
import { present } from '../../media-test.fixture'
import { t } from '../../i18n'
import { frameWorkerSource, markFrameWorkerFailed, resetKeptFrameWorker } from '../../lib/media/frameWorkerKeep'
import { usePermissionsStore } from '../../stores/permissions'
import { useToastStore } from '../../stores/toast'
import * as voiceSession from '../lib/voiceSession'
import { FakePC, grantMic, installHarness, installRecordingCall, joinOf, micRequests, setup, SFU_OFFER } from './useWebRTC.harness.fixture'
import { MIC_WAIT_MS } from './webrtc/joinMicrophone'
import { HANDOVER_MS } from './webrtc/micHandover'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
const FIREFOX = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0'

installHarness()

// Every test is a page of its own, hours after the one before.
let today = Date.UTC(2026, 0, 1)
beforeEach(() => {
  today += 3_600_000
  vi.useFakeTimers()
  vi.setSystemTime(today)
  sessionStorage.clear()
})

const runs = (userAgent: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent)
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const joins = (sent: { type: string }[]) => sent.filter(event => event.type === 'voice_join')
const waitingNotices = () => useToastStore().toasts.filter(toast => toast.text === t('voice.micPending'))
const micOf = (voice: { localAudioStream: MediaStream | null }) => present(present(toRaw(voice.localAudioStream)).getAudioTracks()[0])

/** The page loads, and finds the note of the one before it. */
function loads() {
  const call = setup()
  vi.spyOn(call.chat, 'isVoiceChannel').mockReturnValue(true)
  return { ...call, back: call.rtc.resumeVoiceSession() }
}

/** The page that was in the Talk went away `ago` ms before this one comes back into it. */
async function comesBack(ago: number, userAgent = SAFARI) {
  runs(userAgent)
  voiceSession.save('talk', { user: null, muted: false, deafened: false }, null, Date.now() - ago)
  const call = loads()
  await pass(0)
  return call
}

describe('a page that comes back into its call after a reload in WebKit', () => {
  it('is in the Talk at once and opens the microphone only when the page before it has let go of it', async () => {
    const { voice, sent } = await comesBack(300)
    expect(joins(sent)).toEqual([joinOf('talk')])
    await pass(HANDOVER_MS - 300 - 1)
    expect(micRequests).toHaveLength(0)
    await pass(1)
    expect(micRequests).toHaveLength(1)
    await grantMic()
    await pass(0)
    expect(voice.localAudioStream).not.toBeNull()
  })

  it('puts it onto the lines that are there by then', async () => {
    const { chat, voice } = await comesBack(300)
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: SFU_OFFER } })
    await pass(100)
    const pc = present(FakePC.instances.at(-1))
    expect(micRequests).toHaveLength(0)
    await pass(HANDOVER_MS)
    await grantMic()
    await pass(0)
    expect(present(pc.senders[0]).replaceTrack).toHaveBeenLastCalledWith(micOf(voice))
  })

  it('asks at once when the page was gone for long enough', async () => {
    const { sent, back } = await comesBack(HANDOVER_MS)
    expect(micRequests).toHaveLength(1)
    // As always, the join takes the microphone with it.
    expect(joins(sent)).toHaveLength(0)
    await grantMic()
    await back
    expect(joins(sent)).toHaveLength(1)
  })

  it('says nothing about the short wait, but does when the browser then holds the microphone back', async () => {
    await comesBack(0)
    await pass(MIC_WAIT_MS - 1)
    expect(waitingNotices()).toHaveLength(0)
    await pass(1)
    expect(waitingNotices()).toHaveLength(1)
    await grantMic()
    await pass(0)
    expect(waitingNotices()).toHaveLength(0)
  })

  it('says nothing later either when the microphone came', async () => {
    await comesBack(0)
    await pass(HANDOVER_MS)
    await grantMic()
    await pass(MIC_WAIT_MS)
    expect(waitingNotices()).toHaveLength(0)
  })

  it('brings the microphone closed for a member who muted themselves meanwhile', async () => {
    const { voice } = await comesBack(0)
    expect(voice.isMuted).toBe(false)
    voice.toggleMute()
    await pass(HANDOVER_MS)
    await grantMic()
    await pass(100)
    expect(micOf(voice).enabled).toBe(false)
    voice.toggleMute()
    expect(micOf(voice).enabled).toBe(true)
  })

  it('brings it closed with push to talk, until the key is pressed', async () => {
    const { voice } = await comesBack(0)
    voice.inputMode = 'ptt'
    voice.pttKey = 'KeyV'
    await pass(HANDOVER_MS)
    await grantMic()
    await pass(100)
    expect(micOf(voice).enabled).toBe(false)
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV' }))
    await pass(100)
    expect(micOf(voice).enabled).toBe(true)
  })

  it('opens nothing for a member who leaves meanwhile', async () => {
    const { rtc } = await comesBack(0)
    await pass(500)
    rtc.leaveVoiceChannel()
    await pass(MIC_WAIT_MS)
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
    expect(waitingNotices()).toHaveLength(0)
  })

  it('waits as well, and opens one microphone, when they hop into another Talk meanwhile', async () => {
    const { rtc, voice } = await comesBack(0)
    await pass(500)
    void rtc.joinVoiceChannel('other')
    await pass(HANDOVER_MS - 500 - 1)
    expect(micRequests).toHaveLength(0)
    await pass(1)
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1)
    await grantMic()
    await pass(0)
    expect(voice.currentChannelId).toBe('other')
    expect(voice.localAudioStream).not.toBeNull()
  })

  it('counts from the last page when it is loaded again while it waits', async () => {
    const first = await comesBack(0)
    await pass(900)
    window.dispatchEvent(new Event('pagehide'))
    const note = present(sessionStorage.getItem(voiceSession.STORAGE_KEY))
    first.rtc.leaveVoiceChannel()
    sessionStorage.setItem(voiceSession.STORAGE_KEY, note)
    void loads().back
    await pass(HANDOVER_MS - 1)
    expect(micRequests).toHaveLength(0)
    await pass(1)
    expect(micRequests).toHaveLength(1)
  })

  it('never waits longer than the whole time, also when the clock is set back', async () => {
    const { rtc } = await comesBack(0)
    rtc.leaveVoiceChannel()
    vi.setSystemTime(today - 60_000)
    void rtc.joinVoiceChannel('talk')
    await pass(HANDOVER_MS)
    expect(micRequests).toHaveLength(1)
  })
})

describe('a Talk that turns out to be unprotected while the microphone is on its way', () => {
  const offers = async (chat: ReturnType<typeof setup>['chat']) => {
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: SFU_OFFER } })
    await pass(100)
  }
  afterEach(resetKeptFrameWorker)
  const told = () => useToastStore().toasts.map(toast => toast.text)

  it('opens no microphone after the notice that it stays off, and shows it as off', async () => {
    installRecordingCall(false)
    const { chat, voice } = await comesBack(0)
    await offers(chat)
    expect(told()).toEqual([t('voice.mediaUnprotected')])
    expect(voice.isMuted).toBe(true)
    await pass(MIC_WAIT_MS * 2)
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
    expect(told()).toEqual([t('voice.mediaUnprotected')])
  })

  it('closes one the browser was already asked for', async () => {
    installRecordingCall(false)
    const { chat, voice } = await comesBack(0)
    await pass(HANDOVER_MS)
    await offers(chat)
    const mic = await grantMic()
    await pass(100)
    expect(present(mic.getTracks()[0]).stop).toHaveBeenCalled()
    expect(voice.localAudioStream).toBeNull()
  })

  it('stays muted when the member unmutes, and says why again', async () => {
    installRecordingCall(false)
    const { chat, voice } = await comesBack(0)
    await offers(chat)
    useToastStore().toasts.forEach(toast => useToastStore().dismiss(toast.id))
    voice.toggleMute()
    expect(voice.isMuted).toBe(true)
    expect(told()).toEqual([t('voice.mediaUnprotected')])
  })

  it('keeps the choice of a member who only has to load the page again', async () => {
    installRecordingCall(false)
    const { chat, voice } = await comesBack(0)
    markFrameWorkerFailed(frameWorkerSource())
    await offers(chat)
    expect(told()).toEqual([t('voice.frameWorkerMissing')])
    expect(voice.isMuted).toBe(false)
    await pass(MIC_WAIT_MS)
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
  })
})

describe('the choice of a member after a Talk that could not be protected', () => {
  // The page is in Talk "talk", which turns out to be unprotected; `before` is what they did there earlier.
  async function unprotected(before?: (voice: ReturnType<typeof setup>['voice']) => void) {
    installRecordingCall(false)
    const call = await comesBack(0)
    before?.(call.voice)
    call.chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: SFU_OFFER } })
    await pass(100)
    return call
  }
  // The next Talk sends no offer here, so nothing finds it unprotected.
  async function nextTalk({ rtc }: Awaited<ReturnType<typeof unprotected>>) {
    void rtc.joinVoiceChannel('other')
    await pass(HANDOVER_MS)
    await grantMic()
    await pass(100)
  }
  const reloadNote = () => {
    window.dispatchEvent(new Event('pagehide'))
    return JSON.parse(present(sessionStorage.getItem(voiceSession.STORAGE_KEY))) as { muted: boolean }
  }
  afterEach(resetKeptFrameWorker)

  it('is unmuted again in the next Talk, with an open microphone', async () => {
    const call = await unprotected()
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled()
    await nextTalk(call)
    expect(call.voice.isMuted).toBe(false)
    expect(micOf(call.voice).enabled).toBe(true)
  })

  it('is unmuted again once they have left', async () => {
    const { rtc, voice } = await unprotected()
    rtc.leaveVoiceChannel()
    expect(voice.isMuted).toBe(false)
  })

  it('goes into the note for a reload as it was before', async () => {
    await unprotected()
    expect(reloadNote().muted).toBe(false)
  })

  it.each([
    ['muted themselves before', (voice: ReturnType<typeof setup>['voice']) => voice.toggleMute(), () => {}],
    ['deafened themselves while the button was off', () => {}, (voice: ReturnType<typeof setup>['voice']) => { voice.toggleDeafen(); voice.toggleDeafen() }]
  ])('stays muted for a member who %s', async (_, before, meanwhile) => {
    const call = await unprotected(before)
    meanwhile(call.voice)
    expect(reloadNote().muted).toBe(true)
    await nextTalk(call)
    expect(call.voice.isMuted).toBe(true)
    expect(micOf(call.voice).enabled).toBe(false)
  })

  it('stays muted for a member who lost the right to speak there, also once it is given back', async () => {
    const may = ref(true)
    vi.spyOn(usePermissionsStore(), 'canIn').mockImplementation((_, permission) => permission !== 'speak' || may.value)
    const call = await unprotected()
    may.value = false
    await pass(100)
    await nextTalk(call)
    may.value = true
    await pass(100)
    expect(call.voice.isMuted).toBe(true)
    expect(micOf(call.voice).enabled).toBe(false)
  })

  it('has a working push-to-talk key in the next Talk', async () => {
    const call = await unprotected(voice => { voice.inputMode = 'ptt'; voice.pttKey = 'KeyV' })
    await nextTalk(call)
    expect(micOf(call.voice).enabled).toBe(false)
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV' }))
    await pass(100)
    expect(micOf(call.voice).enabled).toBe(true)
  })
})

describe('the file that was told to be loaded anew arrives late', () => {
  afterEach(resetKeptFrameWorker)

  it('leaves the button the member\'s own, and says nothing about the browser', async () => {
    installRecordingCall(false)
    const { chat, voice } = await comesBack(0)
    markFrameWorkerFailed(frameWorkerSource())
    chat.handleWSEvent({ type: 'webrtc_offer', payload: { type: 'offer', sdp: SFU_OFFER } })
    await pass(100)
    resetKeptFrameWorker()
    voice.toggleMute()
    voice.toggleMute()
    expect(voice.isMuted).toBe(false)
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual([t('voice.frameWorkerMissing')])
  })
})

describe('a join that takes no microphone over', () => {
  it.each([['Chrome', CHROME], ['Firefox', FIREFOX]])('asks for it at once after a reload in %s', async (_, userAgent) => {
    await comesBack(0, userAgent)
    expect(micRequests).toHaveLength(1)
  })

  it('asks for it at once in WebKit when no page of this tab was in a call', async () => {
    runs(SAFARI)
    void setup().rtc.joinVoiceChannel('talk')
    await pass(0)
    expect(micRequests).toHaveLength(1)
  })
})
