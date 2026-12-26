import { t } from '../../i18n'

/**
 * A name where no mark can stand beside it (the browser's own notifications):
 * a guest's says so in words.
 */
export function nameWithGuest(name: string, isGuest: boolean | undefined): string {
  return isGuest ? t('chat.guestName', { name }) : name
}

/** The desktop overlay cuts a long name at the end, so the mark stays in front. */
export function overlayGuestName(name: string, isGuest: boolean | undefined): string {
  return isGuest ? t('guestDoor.overlayName', { name }) : name
}

/**
 * The name other people see. A guest's sign-in name is never part of it:
 * an empty display name becomes the word Guest, not the account name.
 */
export function guestFacingName(user: {
  is_guest?: boolean | undefined
  display_name?: string | null | undefined
  username?: string | undefined
}): string {
  if (user.is_guest) {
    const name = typeof user.display_name === 'string' ? user.display_name.trim() : ''
    return name || t('chat.guest')
  }
  return user.display_name || user.username || ''
}
