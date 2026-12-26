import { t } from '../../i18n'

// A deleted account stays as a tombstone whose username starts with this (the
// server reserves the prefix, so nobody can pick it).
const DELETED_PREFIX = 'deleted-'

/** True for the placeholder name of a deleted account. */
export function isDeletedUsername(username: string | undefined): boolean {
  return typeof username === 'string' && username.startsWith(DELETED_PREFIX)
}

/** The name to show for an author: "Deleted member" for a deleted account, never a guest's sign-in name. */
export function shownName(user: { display_name?: string | undefined; username?: string | undefined; is_guest?: boolean | undefined }): string {
  if (isDeletedUsername(user.username)) return t('user.deleted')
  if (user.is_guest) return user.display_name?.trim() || t('chat.guest')
  return user.display_name || user.username || ''
}

/**
 * A message whose author's account was deleted loses its text (the server keeps
 * the bubble so threads stay readable): nothing left to show but a note.
 */
export function isRemovedMessage(msg: {
  username?: string | undefined; content?: string | null | undefined
  attachments?: readonly unknown[] | undefined; embeds?: readonly unknown[] | undefined; poll?: unknown
}): boolean {
  return isDeletedUsername(msg.username) && !msg.content && !msg.attachments?.length && !msg.embeds?.length && !msg.poll
}
