import { usePermissionsStore } from '../stores/permissions'
import { useAuthStore } from '../stores/auth'
import { useServerFeaturesStore } from '../stores/serverFeatures'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { Component } from 'vue'
import GuestMark from '../shared/components/GuestMark.vue'
import MemberRow from './components/MemberRow.vue'
import ReplyPreview from '../chat/components/ReplyPreview.vue'
import ReplyComposerBar from '../chat/components/ReplyComposerBar.vue'
import ForumPostCard from '../forum/components/ForumPostCard.vue'
import StageHandQueue from '../talk/components/StageHandQueue.vue'
import ParticipantTile from '../talk/components/ParticipantTile.vue'
import TalkParticipantList from '../talk/components/TalkParticipantList.vue'
import TalkHeader from '../talk/components/TalkHeader.vue'
import UserProfileModal from './components/UserProfileModal.vue'
import SearchResultItem from '../chat/components/SearchResultItem.vue'
import ThreadRootCard from '../chat/components/ThreadRootCard.vue'
import { useMessageActions } from '../chat/composables/useMessageActions'
import { getDraft, setDraft } from '../chat/lib/drafts'
import { nameWithGuest } from '../shared/lib/guestName'
import { setLocale } from '../i18n'
import { useGuestDoorStore } from '../stores/guestDoor'
import { channelFixture, messageFixture, userFixture, voiceUserFixture } from '../test-fixtures.fixture'

const person = (is_guest: boolean) => ({ ...userFixture({ id: 'max', username: 'max', display_name: 'Max' }), ...(is_guest ? { is_guest } : {}) })
const message = (is_guest: boolean) => messageFixture({ display_name: 'Max', username: 'max', title: 'Trip', ...(is_guest ? { is_guest } : {}) })

// Every place gets the same person, once as a member and once as a guest.
const places: [string, Component, (guest: boolean) => Record<string, unknown>][] = [
  ['the member list', MemberRow, guest => ({ member: person(guest) })],
  ['the quote above a reply', ReplyPreview, guest => ({ reply: { id: 'm1', deleted: false, user_id: 'max', username: 'max', display_name: 'Max', content: 'hi', ...(guest ? { is_guest: true } : {}) } })],
  ['the reply strip of the composer', ReplyComposerBar, guest => ({ target: person(guest) })],
  ['a forum post', ForumPostCard, guest => ({ post: message(guest) })],
  ['the raised hands of a Stage', StageHandQueue, guest => ({ hands: [person(guest)] })],
  ['a tile in a Talk', ParticipantTile, guest => ({ user: person(guest) })],
  ['the list of a Talk', TalkParticipantList, guest => ({ users: [person(guest)] })],
  ['a search result', SearchResultItem, guest => ({ msg: message(guest), terms: ['x'], index: 0, selected: false, voice: false })],
  ['the head of a thread', ThreadRootCard, guest => ({ root: message(guest), actions: useMessageActions() })]
]

let wrapper: VueWrapper | undefined

beforeEach(() => {
  setLocale('en')
  setActivePinia(createPinia())
})
afterEach(() => wrapper?.unmount())

describe('the mark beside the name of a guest', () => {
  it.each(places)('stands in %s, outside the name', (_, component, props) => {
    wrapper = mount(component, { props: props(true) })
    const marks = wrapper.findAll('[data-testid="guest-mark"]')
    expect(marks).toHaveLength(1)
    expect(marks[0]!.attributes('aria-label')).toBe('Guest')
    expect(marks[0]!.text()).toBe('')
    expect(wrapper.text()).toContain('Max')
  })

  it.each(places)('is not in %s for a member', (_, component, props) => {
    wrapper = mount(component, { props: props(false) })
    expect(wrapper.find('[data-testid="guest-mark"]').exists()).toBe(false)
    expect(wrapper.html()).not.toContain('Guest')
  })

  it('does not print a guest sign-in name in the Talk list', () => {
    const guest = { ...userFixture({ id: 'g', username: 'guest-1', display_name: 'Max' }), is_guest: true }
    const member = userFixture({ id: 'a', username: 'anna', display_name: 'Anna' })
    wrapper = mount(TalkParticipantList, { props: { users: [guest, member] } })
    expect(wrapper.text()).toContain('Max')
    expect(wrapper.text()).toContain('@anna')
    expect(wrapper.text()).not.toContain('guest-1')
  })

  it('is read aloud as „Gast“ in German and uses the arch doorway icon', () => {
    setLocale('de')
    wrapper = mount(GuestMark, { props: { size: 14 } })
    expect(wrapper.attributes('aria-label')).toBe('Gast')
    expect(wrapper.attributes('role')).toBe('img')
    expect(wrapper.classes()).toContain('shrink-0')
    expect(wrapper.find('svg').attributes('width')).toBe('14')
    expect(wrapper.find('svg').attributes('viewBox')).toBe('0 0 14 14')
  })

  it('counts participants and guests together in the Talk header once the door is open', () => {
    const channel = channelFixture({ id: 'room', name: 'Game night', type: 'voice' })
    const users = [
      voiceUserFixture({ id: 'a', username: 'anna', display_name: 'Anna Vogt' }),
      voiceUserFixture({ id: 'g', username: 'guest-1', display_name: 'Max', is_guest: true })
    ]
    const door = useGuestDoorStore()
    door.released = true
    door.enabled = true
    wrapper = mount(TalkHeader, { props: { channel, channelName: channel.name, users } })
    expect(wrapper.get('[data-testid=talk-participants]').text()).toContain('2 participants')
    expect(wrapper.get('[data-testid=guest-count]').text()).toBe('1 guest')
  })

  it('hides username, presence, roles, status, bio, activity, membership and mention on a guest profile card', () => {
    const guest = { ...userFixture({ id: 'g', username: 'guest-1', display_name: 'Max', created_at: '2026-12-25T20:38:00Z' }), is_guest: true }
    useServerFeaturesStore().list = ['dm']
    usePermissionsStore().$patch({ info: { can_start_direct_messages: true } as never })
    useAuthStore().user = userFixture({ id: 'me' })
    wrapper = mount(UserProfileModal, { props: { user: guest }, attachTo: document.body })
    expect(wrapper.text()).toContain('Max')
    expect(wrapper.text()).not.toContain('guest-1')
    expect(wrapper.text()).not.toContain('Mention')
    expect(wrapper.text()).not.toContain('Member since')
    expect(wrapper.find('[data-testid=profile-presence]').exists()).toBe(false)
    expect(wrapper.find('[data-testid=profile-role-badge]').exists()).toBe(false)
    expect(wrapper.find('[data-testid=profile-roles]').exists()).toBe(false)
    expect(wrapper.get('[data-testid=profile-guest-since]').text()).toContain('Guest since')
    expect(wrapper.find('[data-testid=profile-message]').exists()).toBe(false)
  })
})

describe('where no icon can stand', () => {
  it('says in words that somebody is a guest', () => {
    expect(nameWithGuest('Max', true)).toBe('Max (guest)')
    expect(nameWithGuest('Max', undefined)).toBe('Max')
    setLocale('de')
    expect(nameWithGuest('Max', true)).toBe('Max (Gast)')
  })
})

describe('a kept draft that replies to a guest', () => {
  it('keeps the mark', () => {
    setDraft('me', 'channel:1', { text: 'hi', reply: { id: 'm1', display_name: 'Max', is_guest: true } })
    expect(getDraft('me', 'channel:1')?.reply?.is_guest).toBe(true)
  })
})
