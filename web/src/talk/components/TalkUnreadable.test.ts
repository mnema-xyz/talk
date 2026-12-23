import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import TalkTile from './TalkTile.vue'
import TalkUnreadableNotice from './TalkUnreadableNotice.vue'
import { useVoiceStore } from '../../stores/voice'
import { useAuthStore } from '../../stores/auth'
import { useToastStore } from '../../stores/toast'
import { setLocale } from '../../i18n'
import { monotonicNow } from '../../lib/media/clock'
import { HEARD_AGAIN_MS } from '../../stores/voice/unreadable'
import { LOST_AFTER_MS, NOTICE_AFTER_MS, REBUILDING_AFTER_MS } from '../lib/unreadable'
import { userFixture, voiceUserFixture } from '../../test-fixtures.fixture'

const rtc = vi.hoisted(() => ({ leaveVoiceChannel: vi.fn(), joinVoiceChannel: vi.fn(async () => undefined) }))
vi.mock('../composables/useWebRTC', () => ({ useWebRTC: () => rtc }))

const me = userFixture({ id: 'me' })
const person = (id: string) => voiceUserFixture({ id, username: id, display_name: id.toUpperCase() })
const members = ['a', 'b', 'c'].map(person)
const memberA = person('a')
const CHANNEL = 'room'
const NOTICE = '[data-testid="talk-unreadable-notice"]'

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  setLocale('en')
  vi.clearAllMocks()
  vi.useFakeTimers()
})
// The shared one-second clock counts its watchers: every mounted component has to go.
const mounted: { unmount(): void }[] = []
afterEach(() => { mounted.splice(0).forEach(w => w.unmount()); vi.useRealTimers() })
function show<T extends { unmount(): void }>(wrapper: T): T { mounted.push(wrapper); return wrapper }

/** I am in the Talk with a, b and c (all sending sound). */
function inCall() {
  useAuthStore().user = me
  const voice = useVoiceStore()
  voice.currentChannelId = CHANNEL
  voice.isConnected = true
  voice.channelUsers = { [CHANNEL]: Object.fromEntries([voiceUserFixture({ id: 'me' }), ...members].map(u => [u.id, u])) }
  return voice
}
async function pass(ms: number) { vi.advanceTimersByTime(ms); await nextTick() }
// The call reports; the clock that judges the duration starts with the next render.
async function report(voice: ReturnType<typeof useVoiceStore>, ids: string[]) {
  const since = monotonicNow()
  voice.setUnreadableSince(Object.fromEntries(ids.map(id => [id, since])))
  await nextTick()
}

describe('a tile of a member whose sound does not arrive', () => {
  it('shows nothing during an ordinary key change, then says the connection is rebuilt, and no speaking ring', async () => {
    const voice = inCall()
    voice.speakingUsers = { a: true }
    const w = show(mount(TalkTile, { props: { user: memberA } }))
    expect(w.find('[data-tile-frame]').classes()).toContain('ring-mnema-accent')
    await report(voice, ['a'])
    await pass(REBUILDING_AFTER_MS - 1000)
    expect(w.find('[data-testid="tile-unreadable"]').exists()).toBe(false)
    await pass(1000)
    expect(w.get('[data-testid="tile-unreadable"]').text()).toBe('Rebuilding the connection')
    expect(w.find('[data-tile-frame]').classes()).not.toContain('ring-mnema-accent')
    expect(w.find('[data-tile-avatar]').classes()).not.toContain('ring-mnema-accent')
  })

  it('stops promising a repair after 30 s, and goes back to normal when the frames open again', async () => {
    const voice = inCall()
    voice.speakingUsers = { a: true }
    const w = show(mount(TalkTile, { props: { user: memberA } }))
    await report(voice, ['a'])
    await pass(LOST_AFTER_MS)
    expect(w.get('[data-testid="tile-unreadable"]').text()).toBe('Sound is not arriving')
    await report(voice, [])
    expect(w.find('[data-testid="tile-unreadable"]').exists()).toBe(false)
    expect(w.find('[data-tile-frame]').classes()).toContain('ring-mnema-accent')
  })
})

describe('the notice', () => {
  it('is for the member who cannot hear most of the others: after 15 s, naming them, with one action', async () => {
    const voice = inCall()
    const w = show(mount(TalkUnreadableNotice))
    await report(voice, ['a', 'b', 'c'])
    await pass(NOTICE_AFTER_MS - 1000)
    expect(w.find(NOTICE).exists()).toBe(false)
    await pass(1000)
    expect(w.get(NOTICE).text()).toContain('You cannot hear 3 members right now.')
    expect(w.get(NOTICE).findAll('button')).toHaveLength(2) // join again, close
    await w.get('[data-testid="talk-unreadable-rejoin"]').trigger('click')
    await flushPromises()
    expect(rtc.leaveVoiceChannel.mock.invocationCallOrder[0]).toBeLessThan(rtc.joinVoiceChannel.mock.invocationCallOrder[0] ?? 0)
    expect(rtc.joinVoiceChannel).toHaveBeenCalledWith(CHANNEL)
  })

  it('never invites anybody because a minority is silent: one member of three, or two of four', async () => {
    const voice = inCall()
    const w = show(mount(TalkUnreadableNotice))
    await report(voice, ['a'])
    await pass(NOTICE_AFTER_MS * 4)
    expect(w.find(NOTICE).exists()).toBe(false)
    voice.channelUsers[CHANNEL] = { ...voice.channelUsers[CHANNEL], d: voiceUserFixture({ id: 'd', username: 'd' }) }
    await report(voice, ['a', 'b'])
    await pass(NOTICE_AFTER_MS * 4)
    expect(w.find(NOTICE).exists()).toBe(false)
    // They are on their tiles and in the one spoken sentence, not in an invitation.
    expect(w.get('[data-testid="talk-unreadable-spoken"]').text()).toBe('The sound of A, B is not arriving.')
  })

  it('does not count a member who is muted as one who sends sound, nor one who left', async () => {
    const voice = inCall()
    voice.handleMuteState({ channel_id: CHANNEL, user_id: 'b', muted: true, deafened: false })
    voice.handleMuteState({ channel_id: CHANNEL, user_id: 'c', muted: true, deafened: false })
    const w = show(mount(TalkUnreadableNotice))
    await report(voice, ['a', 'gone'])
    await pass(NOTICE_AFTER_MS)
    expect(w.get(NOTICE).text()).toContain('You cannot hear A right now.')
  })

  it('can be closed, stays closed for those members until they were heard again, and then comes back', async () => {
    const voice = inCall()
    const w = show(mount(TalkUnreadableNotice))
    await report(voice, ['a', 'b', 'c'])
    await pass(NOTICE_AFTER_MS)
    await w.get('[data-testid="talk-unreadable-close"]').trigger('click')
    expect(w.find(NOTICE).exists()).toBe(false)
    await pass(NOTICE_AFTER_MS * 2)
    expect(w.find(NOTICE).exists()).toBe(false)
    await report(voice, [])
    await pass(HEARD_AGAIN_MS + 1000)
    await report(voice, ['a', 'b', 'c'])
    await pass(NOTICE_AFTER_MS)
    expect(w.find(NOTICE).exists()).toBe(true)
  })

  it('after one rejoin that did not help only says who does not arrive, without a second invitation', async () => {
    const voice = inCall()
    const w = show(mount(TalkUnreadableNotice))
    await report(voice, ['a', 'b', 'c'])
    await pass(NOTICE_AFTER_MS)
    await w.get('[data-testid="talk-unreadable-rejoin"]').trigger('click')
    await flushPromises()
    voice.disconnect()
    voice.currentChannelId = CHANNEL
    voice.isConnected = true
    await report(voice, ['a', 'b', 'c'])
    await pass(NOTICE_AFTER_MS)
    expect(w.get(NOTICE).text()).toContain('The sound of 3 members is not arriving. They should join again.')
    expect(w.find('[data-testid="talk-unreadable-rejoin"]').exists()).toBe(false)
  })

  it('says beforehand that camera and screen share have to be started again', async () => {
    const voice = inCall()
    const w = show(mount(TalkUnreadableNotice))
    await report(voice, ['a', 'b', 'c'])
    await pass(NOTICE_AFTER_MS)
    expect(w.find('[data-testid="talk-unreadable-restart"]').exists()).toBe(false)
    voice.isCameraOn = true
    await nextTick()
    expect(w.get('[data-testid="talk-unreadable-restart"]').text()).toContain('camera again')
    voice.isScreenSharing = true
    await nextTick()
    expect(w.get('[data-testid="talk-unreadable-restart"]').text()).toContain('camera and screen share')
  })

  it('does not leave the member outside without a word when joining again does not happen', async () => {
    const voice = inCall()
    const w = show(mount(TalkUnreadableNotice))
    await report(voice, ['a', 'b', 'c'])
    await pass(NOTICE_AFTER_MS)
    rtc.leaveVoiceChannel.mockImplementationOnce(() => { voice.currentChannelId = null })
    await w.get('[data-testid="talk-unreadable-rejoin"]').trigger('click')
    await flushPromises()
    const toast = useToastStore().toasts.at(-1)
    expect(toast?.text).toBe('You are no longer in the Talk. Join again.')
    toast?.action?.onClick()
    expect(rtc.joinVoiceChannel).toHaveBeenLastCalledWith(CHANNEL)
  })
})

describe('what a screen reader hears', () => {
  it('is one sentence for all members, and a member changes it at most once in 30 s', async () => {
    const voice = inCall()
    const w = show(mount(TalkUnreadableNotice))
    const spoken = () => w.get('[data-testid="talk-unreadable-spoken"]').text()
    expect(spoken()).toBe('')
    await report(voice, ['a', 'b'])
    await pass(REBUILDING_AFTER_MS)
    expect(spoken()).toBe('Rebuilding the connection to A, B.')
    // B is heard again and A is lost after 30 s, but nothing new is said about either within 30 s of the first sentence.
    await report(voice, ['a'])
    await pass(16_000)
    expect(spoken()).toBe('Rebuilding the connection to A, B.')
    await pass(14_000)
    expect(spoken()).toBe('The sound of A is not arriving.')
  })
})
