import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ProfileActivity from './ProfileActivity.vue'
import { useAuthStore } from '../../stores/auth'
import { usePermissionsStore } from '../../stores/permissions'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useToastStore } from '../../stores/toast'
import { ApiError, type ApiOptions } from '../../shared/lib/api'
import type { PermissionsInfo, User } from '../../types/domain'
import { setLocale } from '../../i18n'
import { fixtureId, userFixture } from '../../test-fixtures.fixture'

const http = vi.hoisted(() => ({ api: vi.fn<(url: string, options?: ApiOptions) => Promise<unknown>>() }))
vi.mock('../../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../shared/lib/api')>()), api: http.api
}))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('../../shared/lib/confirm', () => ({ confirm: confirmMock }))

const info: PermissionsInfo = { owner: false, permissions: 0, max_upload_mb: 50, role_ids: [], top_position: 0, catalog: [], channels: [], activity_stats_enabled: true }
const ann = userFixture({ id: fixtureId(2), username: 'ann', display_name: 'Ann' })
const bob = userFixture({ id: fixtureId(3), username: 'bob', display_name: 'Bob' })
const totals = { voice_seconds: 3600, message_count: 12 }

let wrapper: VueWrapper | undefined
function profile(user: Partial<User>, { owner = false, isSelf = false, community = true, features = ['profile.activity_privacy', 'notices.system'] } = {}) {
  useAuthStore().user = userFixture({ id: fixtureId(1), role: owner ? 'admin' : 'user' })
  const server = useServerFeaturesStore()
  server.list = features
  server.loaded = true
  usePermissionsStore().info = { ...info, owner, activity_stats_enabled: community }
  wrapper = mount(ProfileActivity, { props: { user, isSelf } })
  return wrapper
}
const stats = (w: VueWrapper) => w.find('[data-testid="activity-stats"]')
const look = (w: VueWrapper) => w.find('[data-testid="activity-look"]')

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  http.api.mockReset()
  confirmMock.mockReset()
})
afterEach(() => { wrapper?.unmount() })

describe('activity on a profile', () => {
  it('shows the totals it was given; one that is missing beside the other is none', () => {
    const w = profile({ ...ann, message_count: 7 })
    expect(stats(w).text()).toContain('None yet')
    expect(stats(w).text()).toContain('7')
    expect(w.find('[data-testid="activity-none"]').exists()).toBe(false)
  })

  it('shows the member their own as none when they have none yet', () => {
    const w = profile(userFixture({ id: fixtureId(1) }), { isSelf: true })
    expect(stats(w).text()).toContain('0')
  })

  it('says the same neutral words for a member who hides them and one who has none yet: the server sends the same', () => {
    const w = profile(ann)
    expect(stats(w).exists()).toBe(false)
    expect(w.get('[data-testid="activity-none"]').text()).toBe('No details')
    expect(w.text()).not.toMatch(/hid|Ann/i)
    expect(look(w).exists()).toBe(false)
  })

  it('leaves the whole section out while the community shows no activity, for the Owner too', () => {
    expect(profile(ann, { community: false, owner: true }).find('div').exists()).toBe(false)
  })

  it('reads a missing total of an older server as none', () => {
    expect(stats(profile(ann, { features: [] })).text()).toContain('0')
  })
})

describe('the Owner looking at hidden totals', () => {
  it('asks first and says that the member will be told; without a yes nothing is requested', async () => {
    confirmMock.mockResolvedValue(false)
    const w = profile(ann, { owner: true })
    await look(w).trigger('click')
    await flushPromises()
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining('If Ann hides the numbers, Ann is told right away') }))
    expect(http.api).not.toHaveBeenCalled()
    expect(stats(w).exists()).toBe(false)
  })

  it('shows the answer once: another profile, or the same one opened again, starts without it', async () => {
    confirmMock.mockResolvedValue(true)
    http.api.mockResolvedValue(totals)
    const w = profile(ann, { owner: true })
    await look(w).trigger('click')
    await flushPromises()
    expect(http.api).toHaveBeenCalledExactlyOnceWith(`/api/admin/users/${ann.id}/activity-view`, expect.objectContaining({ method: 'POST' }))
    expect(stats(w).text()).toContain('12')
    expect(w.get('[role="status"]').text()).toBe('Retrieved once. Ann was told.')
    await w.setProps({ user: bob })
    expect(stats(w).exists()).toBe(false)
    await w.setProps({ user: ann })
    expect(stats(w).exists()).toBe(false)
    expect(look(w).exists()).toBe(true)
  })

  it('drops an answer that arrives after another profile was opened', async () => {
    confirmMock.mockResolvedValue(true)
    let answer = (_value: unknown) => {}
    http.api.mockReturnValue(new Promise(resolve => { answer = resolve }))
    const w = profile(ann, { owner: true })
    await look(w).trigger('click')
    await flushPromises()
    await w.setProps({ user: bob })
    answer(totals)
    await flushPromises()
    expect(stats(w).exists()).toBe(false)
  })

  it('shows no totals when the request fails and says so', async () => {
    confirmMock.mockResolvedValue(true)
    http.api.mockRejectedValue(new ApiError(409, 'CONFLICT', 'this community shows no activity totals'))
    const w = profile(ann, { owner: true })
    await look(w).trigger('click')
    await flushPromises()
    expect(stats(w).exists()).toBe(false)
    expect(useToastStore().toasts).toHaveLength(1)
    expect(look(w).attributes('disabled')).toBeUndefined()
  })

  it('gives up on an answer that never comes, in the member\'s language', async () => {
    confirmMock.mockResolvedValue(true)
    http.api.mockRejectedValue(new DOMException('signal timed out', 'TimeoutError'))
    const w = profile(ann, { owner: true })
    await look(w).trigger('click')
    await flushPromises()
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual(['Couldn’t get the statistics. Try again.'])
    expect(http.api.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('is offered to nobody else, not on the own profile and not on a server without it', () => {
    expect(look(profile(ann)).exists()).toBe(false)
    expect(look(profile(ann, { owner: true, isSelf: true })).exists()).toBe(false)
    expect(look(profile(ann, { owner: true, features: ['profile.activity_privacy'] })).exists()).toBe(false)
    expect(look(profile({ ...ann, ...totals }, { owner: true })).exists()).toBe(false)
  })
})
