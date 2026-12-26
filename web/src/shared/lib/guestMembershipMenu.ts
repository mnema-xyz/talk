// The entries of a guest's menu that speak about the visit itself: since when,
// taking in as a member, the link they came through, and deleting at once.
import { Link2Off, Trash2, UserMinus, UserPlus } from '@lucide/vue'
import type { ContextMenuItem } from '../components/menuTypes'
import { useAuthStore } from '../../stores/auth'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { useGuestMembershipStore } from '../../stores/guestMembership'
import { usePermissionsStore } from '../../stores/permissions'
import { locale, t } from '../../i18n'
import { closeGuestLink, deleteGuestNow, openTakeIn, takeBack } from './guestMembershipActions'
import { guestPersonItems } from './guestMenu'
import { guestFacingName } from './guestName'
import { timeShort } from './time'

type Guest = { id: string; is_guest?: boolean; display_name?: string | null | undefined; username?: string | undefined }

function shownGuest(member: Guest): boolean {
  return !!member.is_guest && useGuestDoorStore().open
}

/** "Max, guest since 9:38 PM" on top of the menu. */
export function guestHeadItems(member: Guest): ContextMenuItem[] {
  if (!shownGuest(member)) return []
  const name = guestFacingName(member)
  const came = useGuestMembershipStore().came[member.id]
  const label = came ? t('guestDoor.menuSince', { name, time: timeShort(came, locale.value) }) : name
  return [{ id: 'guest-since', type: 'info', label }]
}

export function guestTakeInItems(member: Guest): ContextMenuItem[] {
  const info = useGuestMembershipStore().known[member.id]
  if (!shownGuest(member) || !info?.asked_at) return []
  const name = guestFacingName(member)
  if (!info.allowed_by_id) {
    return [
      { id: 'guest-wants', type: 'info', label: t('guestDoor.wouldLike') },
      { id: 'guest-take-in', label: t('guestDoor.takeInMenu'), icon: UserPlus, action: () => openTakeIn(member.id) }
    ]
  }
  const state: ContextMenuItem = { id: 'guest-allowed', type: 'info', label: t('guestDoor.maySignUp') }
  if (!info.can_take_back) return [state]
  return [state, { id: 'guest-take-back', label: t('guestDoor.takeBackMenu', { name }), icon: UserMinus, action: () => void takeBack(member.id, name) }]
}

function closeLinkItem(member: Guest): ContextMenuItem[] {
  const info = useGuestMembershipStore().known[member.id]
  if (!info) return []
  const own = info.link_owner_id === useAuthStore().user?.id
  if (!own && !usePermissionsStore().can('create_invites')) return []
  const label = own ? t('guestDoor.closeOwnLink') : t('guestDoor.closeTheirLink', { name: info.link_owner_name })
  return [{ id: 'guest-close-link', label, icon: Link2Off, danger: true, action: () => void closeGuestLink(info.link_id, label) }]
}

function eraseItem(member: Guest): ContextMenuItem[] {
  if (!useAuthStore().isAdmin && !usePermissionsStore().can('administrator')) return []
  const name = guestFacingName(member)
  const came = useGuestMembershipStore().came[member.id]
  const since = came ? t('guestDoor.eraseSince', { name, time: timeShort(came, locale.value) }) : ''
  return [{ id: 'guest-erase', label: t('guestDoor.eraseNow'), icon: Trash2, danger: true, action: () => void deleteGuestNow(member.id, name, since) }]
}

/** A guest has no account to disable or sessions to end: only what a visit allows. */
export function guestSection(member: Guest): ContextMenuItem[] {
  if (!shownGuest(member)) return []
  const items = [...guestPersonItems(member), ...closeLinkItem(member), ...eraseItem(member)]
  return items.length ? [{ type: 'separator' }, ...items] : []
}

/** Called when a guest's menu or card opens. */
export function lookAtGuest(member: Guest) {
  if (shownGuest(member)) void useGuestMembershipStore().look(member.id)
}
