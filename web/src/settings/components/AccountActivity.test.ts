import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AccountActivity from './AccountActivity.vue'
import { usePermissionsStore } from '../../stores/permissions'
import { useToastStore } from '../../stores/toast'
import type { ApiOptions } from '../../shared/lib/api'
import { setLocale } from '../../i18n'

const http = vi.hoisted(() => ({ api: vi.fn<(url: string, options?: ApiOptions) => Promise<unknown>>() }))
vi.mock('../../shared/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../shared/lib/api')>()), api: http.api
}))

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  http.api.mockReset().mockResolvedValue({ dm_policy: 'everyone', hide_activity: false })
})

describe('hiding the own activity', () => {
  it('saves at once, sends only this choice and confirms it', async () => {
    const w = mount(AccountActivity)
    await flushPromises()
    const toggle = w.get('[data-testid="hide-activity"]')
    expect(toggle.attributes('aria-checked')).toBe('false')
    expect(w.get(`[id="${toggle.attributes('aria-describedby')}"]`).text()).toContain('You still see them yourself')
    http.api.mockResolvedValue({ dm_policy: 'nobody', hide_activity: true })
    await toggle.trigger('click')
    await flushPromises()
    expect(http.api).toHaveBeenLastCalledWith('/api/users/me/privacy', expect.objectContaining({ method: 'PUT', json: { hide_activity: true } }))
    expect(toggle.attributes('aria-checked')).toBe('true')
    expect(w.text()).toContain('Saved')
  })

  it('keeps showing what is stored when saving fails', async () => {
    const w = mount(AccountActivity)
    await flushPromises()
    http.api.mockRejectedValue(new DOMException('signal timed out', 'TimeoutError'))
    await w.get('[data-testid="hide-activity"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="hide-activity"]').attributes('aria-checked')).toBe('false')
    expect(w.get('[data-testid="hide-activity"]').attributes('disabled')).toBeUndefined()
    expect(useToastStore().toasts.map(toast => toast.text)).toEqual(['Could not save your changes.'])
  })

  it('claims no state it could not read, and reads again on request', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    http.api.mockRejectedValueOnce(new Error('offline'))
    const w = mount(AccountActivity)
    await flushPromises()
    expect(w.find('[data-testid="hide-activity"]').exists()).toBe(false)
    await w.get('[data-testid="activity-privacy-failed"] button').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="hide-activity"]').exists()).toBe(true)
  })

  it('stays available while the community shows no activity, and says that it does not', async () => {
    usePermissionsStore().info = { owner: false, permissions: 0, max_upload_mb: 50, role_ids: [], top_position: 0, catalog: [], channels: [], activity_stats_enabled: false }
    const w = mount(AccountActivity)
    await flushPromises()
    expect(w.find('[data-testid="hide-activity"]').exists()).toBe(true)
    expect(w.get('[data-testid="activity-community-off"]').text()).toContain('shows no activity at the moment')
  })
})
