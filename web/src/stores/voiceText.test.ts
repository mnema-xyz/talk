import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useVoiceTextStore } from './voiceText'
import { setLocale } from '../i18n'
import { ApiError, type ApiOptions } from '../shared/lib/api'

const apiMock = vi.fn<(path: string, options?: ApiOptions) => Promise<unknown>>()
vi.mock('../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../shared/lib/api')>()),
  api: (...args: [path: string, options?: ApiOptions]) => apiMock(...args)
}))

const WAITING = { state: 'waiting' }
const event = (media: string, state: 'done' | 'none' | 'later', text?: string) =>
  ({ channel_id: 'ch', message_id: `msg-${media}`, media_id: media, state, ...(text === undefined ? {} : { text }) })

/** An answer the test gives when it likes. */
function later() {
  let give!: (value: unknown) => void
  apiMock.mockImplementationOnce(() => new Promise(resolve => { give = resolve }))
  return (value: unknown) => give(value)
}

const asked = () => apiMock.mock.calls.map(c => c[0])

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  apiMock.mockReset()
  apiMock.mockResolvedValue(WAITING)
})

describe('the text of a voice message, as asked for', () => {
  it('asks with a POST and keeps what the server answers', async () => {
    const store = useVoiceTextStore()
    apiMock.mockResolvedValueOnce({ state: 'done', text: 'hello' })
    await store.ask('a', 'msg-a')
    expect(apiMock).toHaveBeenCalledWith('/api/media/a/voice-text', expect.objectContaining({ method: 'POST' }))
    expect(store.entries.get('a')).toMatchObject({ state: 'done', text: 'hello' })
  })

  it('refuses an answer that is none of ours', async () => {
    const store = useVoiceTextStore()
    await store.ask('a', 'msg-a')
    const { decode } = apiMock.mock.calls[0]![1] as unknown as { decode: (value: unknown) => unknown }
    expect(() => decode({ state: 'later' })).toThrow()
    expect(() => decode({ state: 'done', text: 5 })).toThrow()
    expect(() => decode(null)).toThrow()
    expect(decode({ state: 'none' })).toEqual({ state: 'none' })
  })

  it('keeps why a request was refused', async () => {
    const store = useVoiceTextStore()
    apiMock.mockRejectedValueOnce(new ApiError(429, 'RATE_LIMITED', 'You are waiting for two.'))
    await store.ask('a', 'msg-a')
    expect(store.entries.get('a')).toMatchObject({ state: 'refused', text: 'You are waiting for two.' })
  })

  it('does not let a late answer overwrite what an event already told', async () => {
    const store = useVoiceTextStore()
    const answer = later()
    const asking = store.ask('a', 'msg-a')
    store.heard(event('a', 'done', 'here'))
    answer(WAITING)
    await asking
    expect(store.entries.get('a')).toMatchObject({ state: 'done', text: 'here' })
  })

  it('does not let a late refusal overwrite it either, nor bring back a dropped text', async () => {
    const store = useVoiceTextStore()
    let fail!: (error: unknown) => void
    apiMock.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    const asking = store.ask('a', 'msg-a')
    store.dropMessage('msg-a')
    fail(new ApiError(410, 'GONE', 'gone'))
    await asking
    expect(store.entries.has('a')).toBe(false)
    const answer = later()
    const again = store.ask('a', 'msg-a')
    store.drop('a')
    answer({ state: 'done', text: 'x' })
    await again
    expect(store.entries.has('a')).toBe(false)
  })
})

describe('the voice_text event', () => {
  it('is ignored for a text nobody asked for here', () => {
    const store = useVoiceTextStore()
    store.heard(event('a', 'done', 'x'))
    expect(store.entries.size).toBe(0)
  })

  it('brings the text, the end of it, and "later" to who waits', async () => {
    const store = useVoiceTextStore()
    await store.ask('a', 'msg-a')
    store.heard(event('a', 'later'))
    expect(store.entries.get('a')?.state).toBe('later')
    await store.ask('a', 'msg-a')
    store.heard(event('a', 'done', 'words'))
    expect(store.entries.get('a')).toMatchObject({ state: 'done', text: 'words' })
    store.heard(event('a', 'none'))
    expect(store.entries.get('a')).toMatchObject({ state: 'none', text: '' })
  })

  it('takes "later" only while waiting', async () => {
    const store = useVoiceTextStore()
    apiMock.mockResolvedValueOnce({ state: 'done', text: 'kept' })
    await store.ask('a', 'msg-a')
    store.heard(event('a', 'later'))
    expect(store.entries.get('a')?.state).toBe('done')
  })

  it('leaves a text the author removed here as removed', async () => {
    const store = useVoiceTextStore()
    await store.ask('a', 'msg-a')
    apiMock.mockResolvedValueOnce(null)
    await store.remove('a', 'msg-a')
    expect(apiMock).toHaveBeenLastCalledWith('/api/media/a/voice-text', { method: 'DELETE' })
    store.heard(event('a', 'none'))
    store.heard(event('a', 'done', 'back?'))
    expect(store.entries.get('a')?.state).toBe('removed')
  })

  it('writes nothing when the removal is answered after sign-out', async () => {
    const store = useVoiceTextStore()
    await store.ask('a', 'msg-a')
    const answer = later()
    const removing = store.remove('a', 'msg-a')
    store.reset()
    answer(null)
    await removing
    expect(store.entries.size).toBe(0)
  })

  it('keeps the text when the removal is refused', async () => {
    const store = useVoiceTextStore()
    apiMock.mockResolvedValueOnce({ state: 'done', text: 'kept' })
    await store.ask('a', 'msg-a')
    apiMock.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'busy'))
    await expect(store.remove('a', 'msg-a')).rejects.toThrow('busy')
    expect(store.entries.get('a')?.text).toBe('kept')
  })
})

describe('after a reconnect', () => {
  async function seeded() {
    const store = useVoiceTextStore()
    for (const id of ['wait', 'done', 'none', 'wait2']) store.show(id)
    for (const id of ['wait', 'done', 'none', 'wait2']) {
      apiMock.mockResolvedValueOnce(id === 'done' ? { state: 'done', text: 'old' } : id === 'none' ? { state: 'none' } : WAITING)
      await store.ask(id, `msg-${id}`)
    }
    apiMock.mockClear()
    return store
  }

  it('asks again, one after the other, for what is shown as waiting or as text', async () => {
    const store = await seeded()
    const first = later()
    const running = store.resync()
    expect(asked()).toEqual(['/api/media/wait/voice-text'])
    first({ state: 'done', text: 'missed' })
    await running
    expect(asked()).toEqual(['/api/media/wait/voice-text', '/api/media/done/voice-text', '/api/media/wait2/voice-text'])
    expect(store.entries.get('wait')).toMatchObject({ state: 'done', text: 'missed' })
  })

  it('keeps what is shown when asking again fails, and drops a text its author removed meanwhile', async () => {
    const store = await seeded()
    apiMock.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'busy')).mockResolvedValueOnce({ state: 'none' })
    await store.resync()
    expect(store.entries.get('wait')?.state).toBe('waiting')
    expect(store.entries.get('done')).toMatchObject({ state: 'none', text: '' })
  })

  it('leaves the rest to the newer round when the line drops again meanwhile', async () => {
    const store = await seeded()
    const first = later()
    const older = store.resync()
    await store.resync()
    apiMock.mockClear()
    first(WAITING)
    await older
    expect(asked()).toEqual([])
  })

  it('gives up the older round when another reconnect or a sign-out comes', async () => {
    const store = await seeded()
    const first = later()
    const running = store.resync()
    store.reset()
    first({ state: 'done', text: 'late' })
    await running
    expect(asked()).toHaveLength(1)
    expect(store.entries.size).toBe(0)
  })
})
