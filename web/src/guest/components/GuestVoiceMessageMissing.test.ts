import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import GuestMessageRow from './GuestMessageRow.vue'
import { guestI18nPlugin } from '../lib/guestI18n'
import { tooltip } from '../../directives/tooltip'
import { voiceAttachment } from '../../shared/voiceMessage.fixture'
import type { GuestchatMessage } from '../../types/rest'

// A new release meanwhile: the player's script is gone from the server.
vi.mock('./GuestVoiceMessage.vue', () => { throw new Error('chunk is gone') })

enableAutoUnmount(afterEach)

const { voice_ms, voice_peaks } = voiceAttachment()
const message: GuestchatMessage = {
  id: 'm1', author: { id: 'u', name: 'Anna', is_guest: false, is_bot: false }, text: '', created_at: '2026-12-31T10:00:00Z',
  is_edited: false, for_you: false, reactions: [],
  files: [{ id: 'f1', name: 'voice-message.m4a', mime_type: 'audio/mp4', size_bytes: 10, url: '/api/guest/files/f1', voice_ms: voice_ms!, voice_peaks: voice_peaks! }]
}

describe('a voice message on the guest page when the player cannot be loaded', () => {
  it('stays a link to the file', async () => {
    const w = mount(GuestMessageRow, {
      props: { message, isOwn: false, canWrite: true, canReact: true },
      global: { plugins: [guestI18nPlugin], directives: { tooltip }, config: { errorHandler: () => {} } }
    })
    await vi.dynamicImportSettled()
    await flushPromises()
    expect(w.get('a').attributes('href')).toBe('/api/guest/files/f1')
  })
})
