// The two ways to end a "Who's in?" and what is said before: calling it off,
// and deleting its message, which the server treats as calling it off.
import type { Message } from '../../types/domain'
import { useAuthStore } from '../../stores/auth'
import { useBlocksStore } from '../../stores/blocks'
import { useChatStore } from '../../stores/chat'
import { useToastStore } from '../../stores/toast'
import { caughtErrorMessage } from '../../shared/lib/api'
import { confirm } from '../../shared/lib/confirm'
import { shownName } from '../../shared/lib/deletedUser'
import { t } from '../../i18n'
import { roundNow } from './roundClock'
import { nameList } from './roundText'
import { roundView } from './rounds'

const MAX_NAMES = 3

/** The round of a message while it takes answers: only then does its end concern anybody. */
export function openRound(msg: Message) {
  if (!msg.round) return null
  const view = roundView(msg.round, msg.created_at, roundNow().getTime())
  return view.takesAnswers ? { round: msg.round, view } : null
}

/**
 * Who else said yes, and that they are normally told. Empty when the server tells nobody any more, or nobody can be named.
 * Left out is who this page knows is not told: an account that is gone from the member list, and who the member who asked
 * has blocked. Whether somebody blocked them, or can no longer see the channel, is not known here: hence "normally".
 */
function whoSaidYes(msg: Message): string {
  const open = openRound(msg)
  if (!open?.view.tellsOnEnd) return ''
  if (!open.round.in.length) return t('round.nobodyTold')
  const me = useAuthStore().user?.id
  const members = useChatStore().members
  // Only a block between them and who asked counts; one of a moderator who deletes does not.
  const blocked = (id: string) => msg.user_id === me && useBlocksStore().isBlocked(id)
  const others = open.round.in.flatMap(id => members.find(m => m.id === id && id !== me && !blocked(id)) ?? [])
  return others.length ? t('round.told', { count: others.length, names: nameList(others.map(shownName), MAX_NAMES) }) : ''
}

const sentences = (...parts: string[]) => parts.filter(Boolean).join(' ')

async function callOff(msg: Message) {
  try {
    await useChatStore().callOffRound(msg.channel_id, msg.id)
  } catch (err) {
    useToastStore().error(caughtErrorMessage(err, t('round.failed')))
  }
}

/** Asks, then calls the round off. */
export async function confirmCallOff(msg: Message): Promise<void> {
  const ok = await confirm({
    title: t('round.callOffTitle'), body: sentences(whoSaidYes(msg), t('round.callOffFinal')),
    confirmLabel: t('round.callOff'), cancelLabel: t('round.keep'), danger: true
  })
  if (ok) await callOff(msg)
}

/** Asks before the message of an open round is deleted. Who asked it is offered to only call it off. */
export function confirmDeleteRound(msg: Message): Promise<boolean> {
  const mine = msg.user_id === useAuthStore().user?.id
  return confirm({
    title: t('chat.deleteTitle'), body: sentences(t('round.deleteEnds'), whoSaidYes(msg)),
    confirmLabel: t(mine ? 'round.deleteAnyway' : 'common.delete'), cancelLabel: t('round.keep'), danger: true,
    ...(mine ? { note: t('round.deleteNote'), alternative: { label: t('round.callOff'), run: () => { void callOff(msg) } } } : {})
  })
}
