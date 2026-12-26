import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { i18nPlugin, setLocale } from '../../i18n'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { QUESTION_SILENCE_MS, useGuestRequestsStore, type GuestQuestion } from '../../stores/guestRequests'
import { useToastStore } from '../../stores/toast'
import { channelFixture, userFixture } from '../../test-fixtures.fixture'
import { ApiError } from '../lib/api'
import GuestRequests from './GuestRequests.vue'

const api = vi.hoisted(() => vi.fn())
vi.mock('../lib/api', async importOriginal => ({ ...(await importOriginal<typeof import('../lib/api')>()), api }))
const sound = vi.hoisted(() => vi.fn())
vi.mock('../../talk/lib/soundEffects', async importOriginal => ({ ...(await importOriginal<typeof import('../../talk/lib/soundEffects')>()), playSoundEffect: sound }))

const leo: GuestQuestion = { id: 'q1', name: 'Leo', scope: 'talk', channel_id: 'room' }
const ida: GuestQuestion = { id: 'q2', name: '<b>Ida</b>', scope: 'post', channel_id: 'board', post_id: 'p1' }

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  setLocale('en')
  api.mockReset()
  api.mockResolvedValue(undefined)
  sound.mockReset()
  useAuthStore().user = userFixture({ id: 'anna' })
  useChatStore().uncategorized = [channelFixture({ id: 'room', name: 'Game night', type: 'voice' })]
})
afterEach(() => {
  useGuestRequestsStore().reset()
  vi.useRealTimers()
  document.body.innerHTML = ''
})

const banners = () => mount(GuestRequests, { attachTo: document.body, global: { plugins: [i18nPlugin] } })

describe('a guest asking to be let in', () => {
  it('shows the name quoted and as plain text, one banner and one sound per question', async () => {
    const wrapper = banners()
    const store = useGuestRequestsStore()
    store.heard(leo)
    store.heard({ ...leo })
    await flushPromises()
    expect(wrapper.findAll('[data-testid=guest-request]')).toHaveLength(1)
    expect(sound).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toMatch(/“Leo”\s+wants to hop in/)
    expect(wrapper.text()).toContain('Game night')
    store.heard(ida)
    await flushPromises()
    expect(wrapper.findAll('[data-testid=guest-request]')).toHaveLength(2)
    expect(wrapper.find('b').exists()).toBe(false)
    expect(wrapper.get('[data-testid=guest-request-announce]').text()).toContain('“Leo” wants to hop in')
  })

  it('takes no focus, and answers only when its own button is pressed', async () => {
    const wrapper = banners()
    useGuestRequestsStore().heard(leo)
    await flushPromises()
    expect(document.activeElement).toBe(document.body)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y' }))
    expect(api).not.toHaveBeenCalled()
    // It came under the finger: that click was meant for something else.
    await wrapper.get('[data-testid=guest-request-yes]').trigger('click')
    expect(api).not.toHaveBeenCalled()
    vi.advanceTimersByTime(700)
    // The server repeats the question; nothing moves, so the button works at once.
    useGuestRequestsStore().heard({ ...leo })
    await wrapper.get('[data-testid=guest-request-yes]').trigger('click')
    expect(api).toHaveBeenCalledWith('/api/guest-requests/q1', { method: 'POST', json: { allow: true } })
    await flushPromises()
    expect(wrapper.find('[data-testid=guest-request]').exists()).toBe(false)
  })

  it('does not answer the next question with the second click of a double click', async () => {
    const wrapper = banners()
    const store = useGuestRequestsStore()
    store.heard(leo)
    store.heard(ida)
    await flushPromises()
    store.done('q1')
    await flushPromises()
    await wrapper.get('[data-testid=guest-request-yes]').trigger('click')
    expect(api).not.toHaveBeenCalled()
    vi.advanceTimersByTime(700)
    await wrapper.get('[data-testid=guest-request-no]').trigger('click', { detail: 2 })
    expect(api).not.toHaveBeenCalled()
    await wrapper.get('[data-testid=guest-request-no]').trigger('click')
    expect(api).toHaveBeenCalledWith('/api/guest-requests/q2', { method: 'POST', json: { allow: false } })
  })

  it('goes when the server says so or falls silent', async () => {
    const wrapper = banners()
    const store = useGuestRequestsStore()
    store.heard(leo)
    vi.advanceTimersByTime(QUESTION_SILENCE_MS - 1)
    store.heard(leo)
    vi.advanceTimersByTime(QUESTION_SILENCE_MS - 1)
    expect(store.questions).toHaveLength(1)
    vi.advanceTimersByTime(1)
    await flushPromises()
    expect(wrapper.find('[data-testid=guest-request]').exists()).toBe(false)
  })

  it('keeps the question on a full link, and drops it when somebody was quicker', async () => {
    const store = useGuestRequestsStore()
    store.heard(leo)
    api.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'it is full right now'))
    await store.answer('q1', true)
    expect(store.questions).toHaveLength(1)
    expect(useToastStore().toasts.map(toast => toast.text)).toContain('it is full right now')
    api.mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', 'gone'))
    await store.answer('q1', true)
    expect(store.questions).toHaveLength(0)
  })

  it('makes no sound while the member does not want to be disturbed', () => {
    useAuthStore().user = userFixture({ id: 'anna', presence: 'dnd' })
    useGuestRequestsStore().heard(leo)
    expect(sound).not.toHaveBeenCalled()
  })
})
