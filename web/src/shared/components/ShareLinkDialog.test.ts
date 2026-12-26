import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { i18nPlugin, setLocale } from '../../i18n'
import { timeShort } from '../lib/time'
import type { GuestLink } from '../../types/rest'
import ShareLinkDialog from './ShareLinkDialog.vue'

const api = vi.hoisted(() => vi.fn())
const confirm = vi.hoisted(() => vi.fn(async () => false))
const copyToClipboard = vi.hoisted(() => vi.fn(async () => true))
vi.mock('../lib/api', async importOriginal => {
  const real = await importOriginal<typeof import('../lib/api')>()
  return { ...real, api }
})
vi.mock('../lib/confirm', () => ({ confirm }))
vi.mock('../lib/clipboard', () => ({ copyToClipboard }))

const code = 'x7Kp2mQa'
const link: GuestLink = {
  ask: true, channel_id: 'room', code, created_at: '2026-12-25T10:00:00Z', created_by: 'me',
  expires_at: '2026-12-25T14:00:00Z', guests: 0, hidden: false, id: 'link', max_guests: 10, scope: 'talk', works: true
}
const empty = {
  links: [] as GuestLink[], max_live: 3, settings: { enabled: true, who: 'create_invites' as const },
  speak_wait_minutes: 5, write_wait_minutes: 0
}

beforeEach(() => {
  setActivePinia(createPinia())
  setLocale('en')
  api.mockReset()
  confirm.mockClear()
  copyToClipboard.mockClear()
  api.mockImplementation((url: string) => {
    if (url === '/api/me/guest-links') return Promise.resolve(empty)
    return Promise.resolve({ ...link, id: 'made', ask: true, max_guests: 2 })
  })
})
afterEach(() => { document.body.innerHTML = '' })

async function openDialog() {
  const wrapper = mount(ShareLinkDialog, {
    props: { target: { channelId: 'room', name: 'Lounge', scope: 'talk', type: 'voice' } },
    attachTo: document.body,
    global: { plugins: [i18nPlugin] }
  })
  await flushPromises()
  return wrapper
}

describe('making a guest link', () => {
  it('starts with the warning, a stepper and one button, and no link yet', async () => {
    const wrapper = await openDialog()
    expect(wrapper.get('[data-testid=share-warning]').text()).toBe('Whoever has this link can listen, talk and read the chat in “Lounge” as soon as they come in.')
    expect(wrapper.get('[data-testid=share-wait]').text()).toBe('A guest who comes in now can speak after 5 min.')
    expect(wrapper.get('[data-testid=share-guests]').text()).toBe('10')
    expect(wrapper.find('[data-testid=share-url]').exists()).toBe(false)
    expect(wrapper.get('[data-testid=share-make]').text()).toBe('Create link')
    wrapper.unmount()
  })

  it('sends Ask me with the chosen life and then shows the real short link', async () => {
    const wrapper = await openDialog()
    const hour = wrapper.findAll('[data-testid=share-hours]').find(button => button.text() === '1 hour')
    await hour!.trigger('click')
    await wrapper.get('[data-testid=share-guests-less]').trigger('click')
    await wrapper.get('[data-testid=share-guests-less]').trigger('click')
    await wrapper.get('[data-testid=share-ask]').trigger('click')
    await wrapper.get('[data-testid=share-make]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/guest-links', expect.objectContaining({
      method: 'POST', json: { channel_id: 'room', hours: 1, max_guests: 8, ask: true }
    }))
    const url = wrapper.get('[data-testid=share-url]')
    expect(url.text()).toBe(`${location.host}/j/${code}`)
    expect(url.text()).not.toContain('%20')
    expect(wrapper.get('[data-testid=share-until]').text()).toBe(timeShort(link.expires_at, 'en'))
    expect(wrapper.get('[data-testid=share-until]').text()).not.toMatch(/2026/)
    expect(wrapper.get('[data-testid=share-copy]').classes()).toContain('w-full')
    await wrapper.get('[data-testid=share-copy]').trigger('click')
    expect(copyToClipboard).toHaveBeenCalledWith(`${location.origin}/j/${code}`, 'Link copied.')
    await wrapper.get('[data-testid=close-link]').trigger('click')
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ body: 'Guests who are still in leave with it.' }))
    wrapper.unmount()
  })

  it('uses the German sentences, and a clock instead of a full date', async () => {
    setLocale('de')
    api.mockImplementation((url: string) => {
      if (url === '/api/me/guest-links') return Promise.resolve({ ...empty, links: [link] })
      return Promise.resolve(link)
    })
    const made = await openDialog()
    expect(made.text()).toContain('Gäste können in „Lounge“ vorbeischauen')
    expect(made.get('[data-testid=share-until]').text()).toBe(timeShort(link.expires_at, 'de'))
    expect(made.get('[data-testid=share-until]').text()).not.toMatch(/2026|\d{1,2}\.\d{1,2}\./)
    expect(made.get('[data-testid=share-ask-made]').attributes('aria-checked')).toBe('true')
    expect(made.get('[data-testid=share-ask-made]').attributes('disabled')).toBeDefined()
    expect(made.text()).toContain('Vorher fragen')
    expect(made.text()).toContain('Jeder Gast wartet, bis du ihn hereinlässt.')
    made.unmount()

    api.mockImplementation((url: string) => (url === '/api/me/guest-links' ? Promise.resolve(empty) : Promise.resolve(link)))
    const form = await openDialog()
    expect(form.get('[data-testid=share-warning]').text()).toBe('Wer diesen Link hat, kann in „Lounge“ zuhören, mitreden und den Chat lesen, sobald er drin ist.')
    expect(form.text()).toContain('Vorher fragen')
    expect(form.text()).not.toContain('reinschauen')
    expect(form.text()).not.toContain('Frag mich')
    form.unmount()
  })
})

describe('the link dialog when something is in the way', () => {
  const mountFor = async (scope: 'chat' | 'post') => {
    const wrapper = mount(ShareLinkDialog, {
      props: { target: { channelId: 'room', name: 'general', scope, type: scope === 'chat' ? 'text' : 'forum', ...(scope === 'post' ? { postId: 'p' } : {}) } },
      attachTo: document.body,
      global: { plugins: [i18nPlugin] }
    })
    await flushPromises()
    return wrapper
  }

  it('warns for a text channel and a forum post in their own words', async () => {
    const chat = await mountFor('chat')
    expect(chat.get('[data-testid=share-warning]').text()).toContain('general')
    chat.unmount()
    const post = await mountFor('post')
    expect(post.get('[data-testid=share-warning]').text()).toContain('every answer')
    post.unmount()
  })

  it('offers no new link at the member’s limit', async () => {
    api.mockResolvedValue({ ...empty, max_live: 1, links: [{ ...link, channel_id: 'elsewhere' }] })
    const wrapper = await mountFor('chat')
    expect(wrapper.find('[data-testid=share-limit]').exists()).toBe(true)
    expect(wrapper.find('[data-testid=share-make]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps the form and says why when the server refuses the link', async () => {
    const wrapper = await openDialog()
    api.mockRejectedValueOnce(new Error('offline'))
    await wrapper.get('[data-testid=share-make]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role=alert]').text()).not.toBe('')
    expect(wrapper.find('[data-testid=share-make]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('moves the life with the arrow keys and counts guests up again', async () => {
    const wrapper = await openDialog()
    await wrapper.findAll('[data-testid=share-hours]')[1]!.trigger('keydown', { key: 'ArrowRight' })
    expect(wrapper.findAll('[data-testid=share-hours]')[2]!.attributes('aria-checked')).toBe('true')
    await wrapper.get('[data-testid=share-guests-less]').trigger('click')
    await wrapper.get('[data-testid=share-guests-more]').trigger('click')
    expect(wrapper.get('[data-testid=share-guests]').text()).toBe('10')
    wrapper.unmount()
  })

  it('closes the link after a yes, and says when that failed', async () => {
    api.mockResolvedValue({ ...empty, links: [link] })
    const wrapper = await openDialog()
    confirm.mockResolvedValueOnce(true)
    api.mockRejectedValueOnce(new Error('offline'))
    await wrapper.get('[data-testid=close-link]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role=alert]').exists()).toBe(true)
    confirm.mockResolvedValueOnce(true)
    api.mockResolvedValueOnce(undefined)
    await wrapper.get('[data-testid=close-link]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid=share-url]').exists()).toBe(false)
    await wrapper.setProps({ target: { channelId: 'room', name: 'Lounge', scope: 'talk', type: 'voice' } })
    wrapper.unmount()
  })
})
