import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { i18nPlugin, setLocale } from '../../i18n'
import GuestArrivals from './GuestArrivals.vue'
import type { ChannelGuest } from '../lib/guestDoor'

const row: ChannelGuest = {
  id: 'g', name: 'Max', channel_id: 'c', link_id: 'l', link_owner_id: 'a', link_owner_name: 'Anna', at: '1', present: true
}

describe('the arrival line', () => {
  it('draws both names beside the sentence, and it is not a message', () => {
    setLocale('en')
    const wrapper = mount(GuestArrivals, { props: { rows: [row] }, global: { plugins: [i18nPlugin] } })
    const line = wrapper.get('[data-testid=guest-arrival]')
    const mid = wrapper.get('[data-testid=guest-arrival-mid]')
    expect(mid.text()).toBe('came as a guest, invited by')
    expect(mid.text()).not.toContain('Max')
    expect(mid.text()).not.toContain('Anna')
    expect(line.text()).toBe('Max came as a guest, invited by Anna')
    expect(line.attributes('aria-live')).toBeUndefined()
    expect(line.attributes('role')).toBeUndefined()
    expect(line.element.tagName).toBe('P')
  })
})
