// Entries on a guest's name and on a guest's message. Remove is offered to the
// link's maker even when they outrank nobody: a guest has no role.
import { Clock, Gavel, Link, UserX } from '@lucide/vue'
import type { Component } from 'vue'
import type { ContextMenuItem } from '../components/menuTypes'
import type { Channel } from '../../types/domain'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useGuestDoorStore } from '../../stores/guestDoor'
import { usePermissionsStore } from '../../stores/permissions'
import { useToastStore } from '../../stores/toast'
import { useVoiceStore } from '../../stores/voice'
import { confirm } from './confirm'
import { guestMenuIds, type GuestMenuFacts } from './guestDoor'
import { guestFacingName } from './guestName'
import { openBan, openTimeout } from './moderationActions'
import { mayShareChannel, openShareLink } from './shareLink'
import { t } from '../../i18n'

type GuestRef = { id: string; display_name?: string | null | undefined; username?: string | undefined }

function placeOf(userId: string): { id: string; talk: boolean } | null {
  const voice = useVoiceStore()
  for (const [id, users] of Object.entries(voice.channelUsers)) {
    if (users[userId]) return { id, talk: true }
  }
  const channel = useChatStore().activeChannel
  return channel ? { id: channel.id, talk: channel.type === 'voice' } : null
}

function factsFor(userId: string, channelId: string, inTalk: boolean): GuestMenuFacts {
  const perms = usePermissionsStore()
  const door = useGuestDoorStore()
  const me = useAuthStore().user?.id
  const linkOwner = !!me && (door.links.some(link => link.created_by === me && link.channel_id === channelId) || door.visits.some(row => row.id === userId && row.link_owner_id === me))
  const ranked = perms.outranksMember(userId)
  return {
    linkOwner,
    kick: perms.can('kick_members'),
    disconnect: perms.can('disconnect_members') || perms.canIn(channelId, 'disconnect_members'),
    inTalk,
    timeout: ranked && perms.can('timeout_members'),
    ban: ranked && perms.can('ban_members')
  }
}

const ICONS: Record<string, Component> = { 'guest-remove': UserX, 'guest-timeout': Clock, 'guest-ban': Gavel }

async function removeGuest(id: string, name: string) {
  const ok = await confirm({
    title: t('guestDoor.removeTitle', { name }),
    body: t('guestDoor.removeBody', { name }),
    confirmLabel: t('guestDoor.remove', { name }),
    danger: true
  })
  if (!ok) return
  const done = await useGuestDoorStore().removeGuest(id)
  if (!done) useToastStore().error(t('guestDoor.removeFailed'))
}

function itemsFor(member: GuestRef & { is_guest?: boolean }, ids: string[]): ContextMenuItem[] {
  const name = guestFacingName({ ...member, is_guest: true })
  const label: Record<string, string> = {
    'guest-remove': t('guestDoor.remove', { name }),
    'guest-timeout': t('moderation.timeoutAction'),
    'guest-ban': t('moderation.banAction')
  }
  return ids.flatMap(id => {
    const icon = ICONS[id]
    if (!icon) return []
    return [{
      id,
      label: label[id] ?? id,
      icon,
      danger: true as const,
      action: () => {
        if (id === 'guest-remove') void removeGuest(member.id, name)
        else if (id === 'guest-timeout') void openTimeout({ id: member.id, display_name: name, username: member.username })
        else void openBan({ id: member.id, display_name: name, username: member.username })
      }
    }]
  })
}

export function guestPersonItems(member: GuestRef & { is_guest?: boolean }): ContextMenuItem[] {
  if (!member.is_guest || !useGuestDoorStore().open) return []
  const place = placeOf(member.id)
  if (!place) return []
  return itemsFor(member, guestMenuIds(factsFor(member.id, place.id, place.talk)))
}

export function guestMessageItems(msg: GuestRef & { is_guest?: boolean; user_id: string; channel_id: string }, inTalk: boolean): ContextMenuItem[] {
  if (!msg.is_guest || !useGuestDoorStore().open) return []
  return itemsFor({ id: msg.user_id, display_name: msg.display_name, username: msg.username }, guestMenuIds(factsFor(msg.user_id, msg.channel_id, inTalk)))
}

/** A Talk or a text channel; a forum shares post by post. */
export function shareGuestItems(channel: Channel): ContextMenuItem[] {
  const scope = channel.type === 'voice' ? 'talk' : 'chat'
  if (channel.type === 'forum' || !mayShareChannel(channel, scope)) return []
  return [{ id: 'share-guest-link', label: t('guestDoor.shareLabel'), icon: Link, action: () => openShareLink({ channelId: channel.id, name: channel.name, scope, type: channel.type }) }]
}
