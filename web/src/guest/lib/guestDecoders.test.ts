import { describe, it, expect } from 'vitest'
import {
  decodeChallenge,
  decodeCheckAnswer,
  decodeGuestHealth,
  decodeMe,
  decodeMessage,
  decodeReactions
} from './guestDecoders'
import {
  decodeGuestChallenge,
  decodeGuestCheckAnswer,
  decodeGuestMe,
  decodeGuestchatMessage,
  decodeGuestchatReactions
} from '../../types/rest'

const UUID1 = '11111111-1111-1111-1111-111111111111'
const UUID2 = '22222222-2222-2222-2222-222222222222'

describe('guestDecoders parity with OpenAPI rest.ts decoders', () => {
  it('accepts valid payloads matching rest.ts and rejects malformed inputs', () => {
    const ch = { challenge: 'abc', tasks: 16, bits: 13 }
    expect(decodeChallenge(ch)).toEqual(decodeGuestChallenge(ch))
    expect(() => decodeChallenge({ challenge: 1 })).toThrow()

    const check = { valid: true, state: 'open', people: 2, place: { scope: 'talk', name: 'Lounge' }, rules: { version: 1, text: 'Be kind' }, ticket: 't' }
    expect(decodeCheckAnswer(check)).toEqual(decodeGuestCheckAnswer(check))
    expect(() => decodeCheckAnswer({ valid: 'yes' })).toThrow()
    expect(() => decodeCheckAnswer({ valid: true, place: { scope: 'bad', name: 'x' } })).toThrow()
    expect(() => decodeCheckAnswer({ valid: true, rules: { version: 'bad' } })).toThrow()

    const me = { id: UUID1, name: 'Max', membership: 'none' as const, place: { scope: 'talk', name: 'Lounge' }, channel_id: UUID2, can_write: true, can_react: true, can_speak: true, entered_at: '2026-12-25T10:00:00Z', ends_at: '2026-12-25T22:00:00Z' }
    expect(decodeMe(me)).toEqual(decodeGuestMe(me))
    expect(() => decodeMe({ ...me, membership: 'bad' })).toThrow()
    expect(() => decodeMe({ id: UUID1 })).toThrow()

    const msg = {
      id: UUID1,
      author: { id: UUID2, name: 'Max', is_guest: true, is_bot: false },
      text: 'hi',
      created_at: '2026-12-25T10:00:00Z',
      is_edited: false,
      files: [{ id: UUID1, name: 'a.png', mime_type: 'image/png', size_bytes: 10, url: '/api/guest/media/' + UUID1 }],
      reactions: [{ emoji: '👍', count: 1, mine: true }],
      quote: { id: UUID2, author: { id: UUID2, name: 'Anna', is_guest: false, is_bot: false }, text: 'yo' },
      for_you: true
    }
    expect(decodeMessage(msg)).toEqual(decodeGuestchatMessage(msg))
    expect(() => decodeMessage({ id: UUID1 })).toThrow()

    const reacts = { message_id: UUID1, reactions: [{ emoji: '👍', count: 1, mine: true }] }
    expect(decodeReactions(reacts)).toEqual(decodeGuestchatReactions(reacts))
    expect(() => decodeReactions({ message_id: 1 })).toThrow()

    expect(decodeGuestHealth({ status: 'ok', community_name: 'Studio', community_icon: 'v1', features: ['guests'] })).toEqual({
      communityName: 'Studio',
      communityIcon: 'v1',
      guestsOpen: true
    })
    expect(() => decodeGuestHealth(null)).toThrow()
  })
})
