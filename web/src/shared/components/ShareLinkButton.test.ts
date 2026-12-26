import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { tooltip } from '../../directives/tooltip'
import { i18nPlugin } from '../../i18n'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { usePermissionsStore } from '../../stores/permissions'
import { channelFixture } from '../../test-fixtures.fixture'
import { closeShareLink, shareTarget } from '../lib/shareLink'
import ShareLinkButton from './ShareLinkButton.vue'

const channel = channelFixture({ id: 'forum', name: 'ideas', type: 'forum' })
const mountButton = (title?: string) => mount(ShareLinkButton, {
  props: { channel, scope: 'post', postId: 'p1', title },
  global: { plugins: [i18nPlugin], directives: { tooltip } }
})

beforeEach(() => {
  setActivePinia(createPinia())
  const door = useGuestDoorStore()
  door.released = true
  door.enabled = true
  vi.spyOn(usePermissionsStore(), 'canIn').mockReturnValue(true)
})
afterEach(() => closeShareLink())

describe('the share button of a forum post', () => {
  it('opens the dialog for this post, named by its title or else the forum', async () => {
    await mountButton('Trip to Rome').get('[data-testid=hop-in]').trigger('click')
    expect(shareTarget.value).toEqual({ channelId: 'forum', name: 'Trip to Rome', scope: 'post', type: 'forum', postId: 'p1' })
    await mountButton().get('[data-testid=hop-in]').trigger('click')
    expect(shareTarget.value?.name).toBe('ideas')
  })

  it('is gone for a member in timeout', () => {
    vi.spyOn(usePermissionsStore(), 'timeoutUntil', 'get').mockReturnValue(Date.now() + 60_000)
    expect(mountButton().find('[data-testid=hop-in]').exists()).toBe(false)
  })
})

describe('the share button of a text channel', () => {
  it('opens the dialog for the channel itself', async () => {
    const general = channelFixture({ id: 'room', name: 'general', type: 'text' })
    const wrapper = mount(ShareLinkButton, { props: { channel: general, scope: 'chat' }, global: { plugins: [i18nPlugin], directives: { tooltip } } })
    await wrapper.get('[data-testid=hop-in]').trigger('click')
    expect(shareTarget.value).toEqual({ channelId: 'room', name: 'general', scope: 'chat', type: 'text' })
  })
})
