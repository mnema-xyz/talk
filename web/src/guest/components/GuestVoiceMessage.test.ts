import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, inject, provide, ref } from 'vue'
import GuestMessageRow from './GuestMessageRow.vue'
import GuestTalkView from './GuestTalkView.vue'
import { guestI18nPlugin, setGuestLocale } from '../lib/guestI18n'
import { GUEST_TALK } from '../lib/guestTalkKey'
import { tooltip } from '../../directives/tooltip'
import { FakeAudio, voiceAttachment } from '../../shared/voiceMessage.fixture'
import { resetMediaStatus } from '../../shared/lib/mediaStatus'
import type { GuestchatMessage } from '../../types/rest'

enableAutoUnmount(afterEach)

beforeEach(() => {
  setGuestLocale('de')
  resetMediaStatus()
  FakeAudio.made = []
  vi.stubGlobal('Audio', FakeAudio)
})
afterEach(() => { vi.unstubAllGlobals() })

const { voice_ms, voice_peaks } = voiceAttachment()
const voice = { id: 'f1', name: 'voice-message.m4a', mime_type: 'audio/mp4', size_bytes: 10, url: '/api/guest/files/f1', voice_ms: voice_ms!, voice_peaks: voice_peaks! }
const message: GuestchatMessage = {
  id: 'm1', author: { id: 'u', name: 'Anna', is_guest: false, is_bot: false }, text: '', created_at: '2026-12-31T10:00:00Z',
  is_edited: false, for_you: false, files: [voice, { id: 'f2', name: 'plan.pdf', mime_type: 'application/pdf', size_bytes: 3, url: '/api/guest/files/f2' }], reactions: []
}

const talk = ref('')
const Host = defineComponent({
  setup() {
    provide(GUEST_TALK, () => talk.value)
    return () => h(GuestMessageRow, { message, isOwn: false, canWrite: true, canReact: true })
  }
})

async function show() {
  talk.value = ''
  const w = mount(Host, { global: { plugins: [guestI18nPlugin], directives: { tooltip } } })
  await vi.dynamicImportSettled()
  await flushPromises()
  return w
}

describe('a voice message on the guest page', () => {
  it('is the player, with its words, and no text to ask for', async () => {
    const w = await show()
    expect(w.get('[data-voice-message]').attributes('aria-label')).toBe('Sprachnachricht, 42 Sekunden')
    expect(w.get('[data-voice-play]').attributes('aria-label')).toBe('Sprachnachricht abspielen')
    expect(w.find('[data-voice-text]').exists()).toBe(false)
    // The other file stays a link.
    expect(w.findAll('a').map(a => a.attributes('href'))).toEqual(['/api/guest/files/f2'])
    setGuestLocale('en')
    await flushPromises()
    expect(w.get('[data-voice-play]').attributes('aria-label')).toBe('Play voice message')
  })

  it('plays the file, and pauses when the guest joins a Talk', async () => {
    const w = await show()
    await w.get('[data-voice-play]').trigger('click')
    expect(FakeAudio.made[0]!.src).toBe('/api/guest/files/f1')
    talk.value = 'room'
    await flushPromises()
    expect(FakeAudio.made[0]!.paused).toBe(true)
  })

  it('plays on a page without a Talk', async () => {
    const w = mount(GuestMessageRow, { props: { message, isOwn: false, canWrite: true, canReact: true }, global: { plugins: [guestI18nPlugin], directives: { tooltip } } })
    await vi.dynamicImportSettled()
    await flushPromises()
    await w.get('[data-voice-play]').trigger('click')
    expect(FakeAudio.made[0]!.paused).toBe(false)
  })

  it('is told by the Talk view whether the guest has a seat', async () => {
    let inTalk: (() => string) | undefined
    const Probe = defineComponent({
      setup() { inTalk = inject(GUEST_TALK); return () => null }
    })
    const me = { id: 'u', name: 'Max', membership: 'none' as const, place: { scope: 'talk' as const, name: 'x' }, channel_id: 'room', can_write: true, can_react: true, can_speak: true, entered_at: '', ends_at: '' }
    const w = mount(GuestTalkView, {
      props: {
        me, communityName: '', participants: [], elapsedLabel: '', micState: 'granted', muted: false, deafened: false, canSpeak: true, voiceNotice: '', soundBlocked: false,
        seated: false, seatLoss: null, messages: [], canWrite: true, canReact: true, locked: false, hasMore: false, loadingOlder: false, sending: false, replyTo: null, typingList: [], errorMsg: '', liveStatus: 'open'
      },
      global: { plugins: [guestI18nPlugin], directives: { tooltip }, stubs: { GuestMessageFeed: Probe, GuestComposer: true } }
    })
    expect(inTalk?.()).toBe('')
    await w.setProps({ seated: true })
    expect(inTalk?.()).toBe('room')
  })
})
