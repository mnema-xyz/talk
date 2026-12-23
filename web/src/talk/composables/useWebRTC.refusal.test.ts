import { describe, it, expect, vi } from 'vitest'
import { present } from '../../media-test.fixture'
import { useToastStore } from '../../stores/toast'
import { t } from '../../i18n'
import { installHarness, joined } from './useWebRTC.harness.fixture'

vi.mock('../lib/noiseSuppressor', async () => (await import('./useWebRTC.noiseSuppressor.fixture')).noiseSuppressorModule)
vi.mock('../lib/soundEffects', () => ({ playSoundEffect: vi.fn() }))

installHarness()

const lastToast = () => present(useToastStore().toasts.at(-1)).text

// The server ends or refuses a seat with a reason. A reason this version does not know (a newer server) must
// still tell the member, in general words: never be dropped, leaving them in a Talk without sound.
describe('a refusal that ends the call', () => {
  it('says what it knows in its own words', async () => {
    const { chat, voice } = await joined()
    chat.handleWSEvent({ type: 'voice_kicked', payload: { channel_id: 'ch-1', reason: 'media_unavailable' } })
    expect(voice.currentChannelId).toBeNull()
    expect(lastToast()).toBe(t('voice.mediaUnavailable'))
    expect(lastToast()).toContain('Lade die Seite neu')
  })

  it('says it in general words when the reason is one of a newer server', async () => {
    const { chat, voice } = await joined()
    chat.handleWSEvent({ type: 'voice_kicked', payload: { channel_id: 'ch-1', reason: 'something_new' } })
    expect(voice.currentChannelId).toBeNull()
    expect(lastToast()).toBe(t('voice.refused'))
  })

  it('says a removal when there is no reason', async () => {
    const { chat } = await joined()
    chat.handleWSEvent({ type: 'voice_kicked', payload: { channel_id: 'ch-1' } })
    expect(lastToast()).toBe(t('voice.kicked'))
  })
})
