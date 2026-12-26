// One share dialog for a Talk, a text channel or a forum post.
import { shallowRef } from 'vue'
import type { Channel } from '../../types/domain'
import { useAuthStore } from '../../stores/auth'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { usePermissionsStore } from '../../stores/permissions'
import { mayShare, type GuestScope } from './guestDoor'

export type ShareTarget = {
  channelId: string
  name: string
  scope: GuestScope
  type: string
  postId?: string | undefined
}

export const shareTarget = shallowRef<ShareTarget | null>(null)

/** Whether the signed-in member is offered to share this place. False while guests are switched off. */
export function mayShareChannel(channel: Channel, scope: GuestScope): boolean {
  const door = useGuestDoorStore()
  const perms = usePermissionsStore()
  const until = perms.timeoutUntil
  return mayShare({
    released: door.released,
    enabled: door.enabled,
    who: door.who,
    scope,
    type: channel.type,
    stage: channel.is_stage === true,
    lobby: channel.is_lobby === true,
    view: perms.canIn(channel.id, 'view_channel'),
    connect: perms.canIn(channel.id, 'connect'),
    manageChannels: perms.can('manage_channels'),
    createInvites: perms.canIn(channel.id, 'create_member_invites'),
    manageInvites: perms.can('create_invites'),
    everyoneViews: true,
    blocked: useAuthStore().user?.rules_pending === true || (until != null && until > Date.now())
  })
}

export function openShareLink(target: ShareTarget) {
  shareTarget.value = target
}

export function closeShareLink() {
  shareTarget.value = null
}
