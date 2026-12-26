import type { GuestMembership } from '../../types/rest'
import { PERMISSION_BITS } from './permissions'

/** A guest who asked to become a member, as GET /api/guests/{id}/membership answers. */
export function membershipFixture(over: Partial<{ [K in keyof GuestMembership]: GuestMembership[K] | undefined }> = {}): GuestMembership {
  const P = PERMISSION_BITS
  const data = {
    id: 'max', name: 'Max', came_at: '2026-12-25T21:38:00Z', asked_at: '2026-12-25T21:40:00Z', can_take_back: false,
    channel_id: 'room', link_id: 'link-1', link_owner_id: 'bea', link_owner_name: 'Bea', place: { scope: 'talk', name: 'Game night' },
    permissions: P.view_channel | P.send_messages | P.connect | P.video | P.send_direct_messages,
    same_name: false, sees: [{ id: 'c1', name: 'general', type: 'text' }, { id: 'c2', name: 'Lounge', type: 'voice' }],
    speak_wait_minutes: 0, write_wait_minutes: 0, ...over
  }
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)) as GuestMembership
}
