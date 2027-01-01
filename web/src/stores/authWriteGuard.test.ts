import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from './auth'
import { api } from '../shared/lib/api'
import { clearAllDrafts, DRAFT_SESSION_KEY } from '../chat/lib/drafts'
import { setLocale } from '../i18n'
import { useAttachmentTray } from '../chat/composables/useAttachmentTray'
import { clearAllTrays, itemsOf } from '../chat/composables/attachmentTrayState'
import { userFixture } from '../test-fixtures.fixture'

const sent = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
  sent.mockClear()
  vi.stubGlobal('fetch', sent)
  useAuthStore().user = userFixture({ id: 'anna' })
})
afterEach(() => {
  clearAllDrafts()
  vi.unstubAllGlobals()
  setLocale('de')
})

// Reactions, edits, polls, forum posts and "Who's in?" all go out through the API client.
describe('a tab whose sign-in another account replaced', () => {
  beforeEach(() => { localStorage.setItem(DRAFT_SESSION_KEY, 'bert:1') })

  it.each([
    ['PUT', '/api/channels/c1/messages/m1/reactions'],
    ['PATCH', '/api/channels/c1/messages/m1'],
    ['POST', '/api/channels/c1/polls'],
    ['DELETE', '/api/users/me/avatar'],
    ['PUT', '/api/auth/password']
  ])('writes nothing: %s %s', async (method, path) => {
    await expect(api(path, { method })).rejects.toThrow('Not sent: you’re no longer signed in here. Reload the page.')
    expect(sent).not.toHaveBeenCalled()
  })

  it.each([
    ['GET', '/api/channels'],
    ['POST', '/api/auth/login'],
    ['POST', '/api/auth/login/2fa'],
    ['POST', '/api/auth/register'],
    ['POST', '/api/auth/logout']
  ])('still asks %s %s', async (method, path) => {
    await api(path, { method })
    expect(sent).toHaveBeenCalledTimes(1)
  })
})

it('uploads nothing when a replaced tab tries a failed file again, and says why on its card', async () => {
  // Uploads with a progress bar go through XMLHttpRequest, not fetch.
  const upload = vi.fn()
  vi.stubGlobal('XMLHttpRequest', upload)
  localStorage.setItem(DRAFT_SESSION_KEY, 'bert:1')
  const tray = useAttachmentTray(() => ({ slot: 'c1', channelId: 'c1' }))
  tray.add([new File(['x'], 'mine.txt', { type: 'text/plain' })])
  await vi.waitFor(() => expect(itemsOf('c1')[0]?.status).toBe('error'))
  tray.retry(itemsOf('c1')[0]!.key)
  await vi.waitFor(() => expect(itemsOf('c1')[0]?.status).toBe('error'))
  expect(itemsOf('c1')[0]?.error).toBe('Not sent: you’re no longer signed in here. Reload the page.')
  expect(upload).not.toHaveBeenCalled()
  clearAllTrays()
})

it.each([['its own account', 'anna:2'], ['nobody', '']])('writes as before while the stored sign-in names %s', async (_, token) => {
  localStorage.setItem(DRAFT_SESSION_KEY, token)
  await api('/api/channels/c1/polls', { method: 'POST' })
  expect(sent).toHaveBeenCalledTimes(1)
})
