import { describe, expect, it } from 'vitest'
import { setLocale, t } from '../../i18n'
import { shownName } from './deletedUser'
import { guestFacingName, nameWithGuest, overlayGuestName } from './guestName'
import { timeShort } from './time'
import {
  arrivalFrom, arrivalsAfter, arrivalsBefore, channelGuests, clockDay, guestCap, guestCount, guestLinkUrl, guestMenuIds,
  linkHours, linkRequest, mayShare, pauseActiveAt, pauseHours, pauseRequest, remainingMinutes, voiceRows, type ShareFacts
} from './guestDoor'

const open: ShareFacts = {
  released: true, enabled: true, who: 'create_invites', scope: 'chat', type: 'text',
  stage: false, lobby: false, view: true, connect: true, manageChannels: false,
  createInvites: true, manageInvites: false, everyoneViews: true, blocked: false
}

describe('a guest name', () => {
  it('never includes the sign-in name', () => {
    setLocale('en')
    expect(guestFacingName({ is_guest: true, display_name: 'Max', username: 'guest-1' })).toBe('Max')
    expect(guestFacingName({ is_guest: true, display_name: '  ', username: 'guest-1' })).toBe('Guest')
    expect(guestFacingName({ display_name: '', username: 'anna' })).toBe('anna')
    expect(shownName({ is_guest: true, display_name: '', username: 'guest-1' })).toBe('Guest')
    expect(shownName({ is_guest: true, display_name: 'Max', username: 'guest-1' })).toBe('Max')
  })
})

describe('a clock time', () => {
  it('is a time of day, and says tomorrow only for the next day', () => {
    const iso = '2026-12-25T14:00:00Z'
    expect(timeShort(iso, 'de')).not.toMatch(/2026|\d{1,2}\.\d{1,2}\./)
    expect(clockDay(iso, new Date('2026-12-25T12:00:00Z'))).toBe('today')
    expect(clockDay(iso, new Date('2026-12-24T12:00:00Z'))).toBe('tomorrow')
    expect(clockDay('not-a-date')).toBe('other')
    expect(remainingMinutes('2026-12-25T15:30:00Z', new Date('2026-12-25T14:00:00Z'))).toEqual({ hours: 1, minutes: 30 })
    expect(remainingMinutes('not-a-date')).toEqual({ hours: 0, minutes: 0 })
  })
})

describe('who may offer a guest link', () => {
  it('is shut when the server has guests switched off or the owner turned them off', () => {
    expect(mayShare({ ...open, released: false })).toBe(false)
    expect(mayShare({ ...open, enabled: false })).toBe(false)
  })
  it('refuses a stage, a lobby, a missing view, a talk without connect, and a hidden place', () => {
    expect(mayShare({ ...open, scope: 'talk', type: 'voice', stage: true })).toBe(false)
    expect(mayShare({ ...open, lobby: true })).toBe(false)
    expect(mayShare({ ...open, view: false })).toBe(false)
    expect(mayShare({ ...open, scope: 'talk', type: 'voice', connect: false })).toBe(false)
    expect(mayShare({ ...open, everyoneViews: false })).toBe(false)
    expect(mayShare({ ...open, everyoneViews: false, manageChannels: true })).toBe(true)
  })
  it('follows who may invite, and a blocked member shares nothing', () => {
    expect(mayShare({ ...open, who: 'manage_invites', manageInvites: false })).toBe(false)
    expect(mayShare({ ...open, who: 'manage_invites', manageInvites: true, createInvites: false })).toBe(true)
    expect(mayShare({ ...open, createInvites: false, manageInvites: false })).toBe(false)
    expect(mayShare({ ...open, blocked: true })).toBe(false)
    expect(mayShare({ ...open, scope: 'post', type: 'text' })).toBe(false)
  })
})

describe('what the page is willing to send', () => {
  it('accepts a life of 1, 4 or 24 hours and refuses any other', () => {
    expect(linkHours(1)).toBe(1)
    expect(linkHours(4)).toBe(4)
    expect(linkHours(24)).toBe(24)
    expect(linkHours(3)).toBeNull()
    expect(linkRequest({ channelId: 'c', scope: 'chat', hours: 3, guests: 2, ask: true })).toBeNull()
  })
  it('accepts 1 to 10 guests and refuses 0 and 11', () => {
    expect(guestCap(1)).toBe(1)
    expect(guestCap(10)).toBe(10)
    expect(guestCap(0)).toBeNull()
    expect(guestCap(11)).toBeNull()
    expect(guestCap(1.5)).toBeNull()
  })
  it('sends ask, the cap and the post on the create body', () => {
    expect(linkRequest({ channelId: 'c', scope: 'post', postId: 'p', hours: 1, guests: 2, ask: true })).toEqual({
      channel_id: 'c', hours: 1, max_guests: 2, ask: true, post_id: 'p'
    })
  })
  it('accepts a pause of 1 to 24 hours, ends a pause with active false, and rejects remove_guests without active', () => {
    expect(pauseHours(0)).toBeNull()
    expect(pauseHours(25)).toBeNull()
    expect(pauseHours(1.2)).toBeNull()
    expect(pauseRequest(true, true, 6)).toEqual({ active: true, remove_guests: true, hours: 6 })
    expect(pauseRequest(true, false, 0)).toBeNull()
    expect(pauseRequest(false, false)).toEqual({ active: false })
    expect(pauseRequest(false, true)).toBeNull()
    expect(pauseActiveAt(null, 1000)).toBe(false)
    expect(pauseActiveAt({ active: false }, 1000)).toBe(false)
    expect(pauseActiveAt({ active: true, until: '2026-12-25T15:00:00Z' }, Date.parse('2026-12-25T14:00:00Z'))).toBe(true)
    expect(pauseActiveAt({ active: true, until: '2026-12-25T15:00:00Z' }, Date.parse('2026-12-25T15:00:00Z'))).toBe(false)
  })
  it('builds the short link from the origin and the code', () => {
    expect(guestLinkUrl('ab/c', 'https://talk.example')).toBe('https://talk.example/j/ab%2Fc')
  })
})

describe('what a guest menu offers', () => {
  const none = { linkOwner: false, kick: false, disconnect: false, inTalk: false, timeout: false, ban: false }
  it('lets the link maker remove a guest without a higher rank, and hides timeout and ban without the right', () => {
    expect(guestMenuIds({ ...none, linkOwner: true })).toEqual(['guest-remove'])
    expect(guestMenuIds({ ...none, kick: true, timeout: false, ban: false })).toEqual(['guest-remove'])
    expect(guestMenuIds({ ...none, inTalk: true, disconnect: true })).toEqual(['guest-remove'])
    expect(guestMenuIds({ ...none, inTalk: false, disconnect: true })).toEqual([])
    expect(guestMenuIds({ ...none, timeout: true, ban: true })).toEqual(['guest-timeout', 'guest-ban'])
  })
})

describe('guests in the talk list', () => {
  const member = { id: 'm', is_guest: false }
  const guest = { id: 'g', is_guest: true }
  it('keeps today\'s order while the door is shut, and groups guests once it is open', () => {
    expect(voiceRows([member, guest], false).map(row => row.user?.id)).toEqual(['m', 'g'])
    expect(voiceRows([member, guest], false).some(row => row.heading)).toBe(false)
    const openRows = voiceRows([guest, member], true)
    expect(openRows.map(row => row.heading ? 'guests' : row.user?.id)).toEqual(['m', 'guests', 'g'])
  })
})

describe('the quiet arrival line', () => {
  const visit = { id: 'g', name: 'Max', channel_id: 'c', link_id: 'l', link_owner_id: 'a', link_owner_name: 'Anna', at: '2026-12-25T10:00:00Z', present: true }
  const left = { id: 'g2', name: 'Leo', channel_id: 'c', link_id: '', link_owner_id: 'a', link_owner_name: 'Anna', at: '2026-12-25T09:00:00Z', present: false }
  it('reads guest_arrived with channel_id and keeps a post visit out of the channel course', () => {
    const row = arrivalFrom({ channel_id: 'c', user: { id: 'g', name: 'Max' }, link_owner: { id: 'a', name: 'Anna' }, at: '2026-12-25T10:00:00Z' })
    expect(row?.channel_id).toBe('c')
    expect(row?.name).toBe('Max')
    expect(row?.present).toBe(true)
    expect(arrivalFrom({ user: { id: 'g' } }, 'c')).toBeNull()
    const post = { ...visit, post_id: 'p' }
    expect(arrivalsBefore([visit, post], { channelId: 'c', prevAt: null, at: '2026-12-25T11:00:00Z' }).map(item => item.id)).toEqual(['g'])
    expect(arrivalsBefore([post], { channelId: 'c', postId: 'p', prevAt: null, at: '2026-12-25T11:00:00Z' })).toHaveLength(1)
    expect(arrivalsAfter([visit], { channelId: 'c', at: '2026-12-25T08:00:00Z' })).toHaveLength(1)
    expect(guestCount([visit, left, post], 'c')).toBe(1)
    expect(guestCount([visit, post], 'c', 'p')).toBe(1)
  })
  it('counts only active guests while keeping past visits from left for arrival lines', () => {
    const rows = channelGuests({
      guests: [{ id: 'g', name: 'Max', link_owner_id: 'a', link_owner_name: 'Anna', at: '2026-12-25T10:00:00Z' }, { id: 'nope' }],
      left: [{ id: 'g2', name: 'Leo', link_owner_id: 'a', link_owner_name: 'Anna', at: '2026-12-25T09:00:00Z' }]
    }, 'c')
    expect(rows.map(row => [row.name, row.present])).toEqual([['Leo', false], ['Max', true]])
    expect(guestCount(rows, 'c')).toBe(1)
    expect(arrivalsBefore(rows, { channelId: 'c', prevAt: null, at: '2026-12-25T11:00:00Z' })).toHaveLength(2)
    expect(channelGuests({ no: true }, 'c')).toEqual([])
  })
})

describe('the overlay name', () => {
  it('puts the mark in front, and leaves the notification form as Max (guest)', () => {
    setLocale('en')
    expect(overlayGuestName('Max', true)).toBe('Guest: Max')
    expect(overlayGuestName('Max', false)).toBe('Max')
    expect(nameWithGuest('Max', true)).toBe('Max (guest)')
    setLocale('de')
    expect(overlayGuestName('Max', true)).toBe('Gast: Max')
    expect(nameWithGuest('Max', true)).toBe(t('chat.guestName', { name: 'Max' }))
    expect(t('guestDoor.arrivedMid')).toBe('hat als Gast vorbeigeschaut, eingeladen von')
    setLocale('en')
    expect(t('guestDoor.guestCount', { count: 1 })).toBe('1 guest')
    expect(t('guestDoor.guestCount', { count: 2 })).toBe('2 guests')
    expect(t('guestDoor.arrivedMid')).not.toContain('Max')
  })
})
