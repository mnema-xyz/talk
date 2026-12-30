import type { SysnoticeNotice } from '../../types/rest'
import { t } from '../../i18n'

/**
 * The sentence for a notice, in the member's language. The server sends only what happened and the username of who did it; the
 * sentence says beside it that this is the Owner. About a "Who's in?" the member said yes to it
 * only says what became of it. A kind of a newer server that this app does not
 * know is named without details.
 */
export function noticeText(notice: Pick<SysnoticeNotice, 'kind' | 'actor_name' | 'count'>): string {
  if (notice.kind === 'round_ready') return t('systemNotices.roundReady')
  if (notice.kind === 'round_off') return t('systemNotices.roundOff')
  if (notice.kind !== 'activity_viewed') return t('systemNotices.unknown')
  const name = notice.actor_name || t('user.deleted')
  return notice.count > 1
    ? t('systemNotices.activityViewedTimes', { name, count: notice.count })
    : t('systemNotices.activityViewed', { name })
}
