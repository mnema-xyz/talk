// The two ways to end a "Who's in?" and what is said before: calling it off,
// and deleting its message, which the server treats as calling it off.
import type { Message } from '../../types/domain'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useToastStore } from '../../stores/toast'
import { caughtErrorMessage } from '../../shared/lib/api'
import { confirm } from '../../shared/lib/confirm'
import { shownName } from '../../shared/lib/deletedUser'
import { t } from '../../i18n'
import { roundNow } from '../composables/useRoundAsk'
import { nameList } from './roundText'
import { roundView } from './rounds'

const MAX_NAMES = 3

/** The round of a message while it takes answers: only then does its end concern anybody. */
export function openRound(msg: Message) {
  if (!msg.round) return null
  const view = roundView(msg.round, msg.created_at, roundNow().getTime())
  return view.takesAnswers ? { round: msg.round, view } : null
}

/** Who said yes and hears of the end. Empty when the server tells nobody any more. */
function whoIsTold(msg: Message): string {
  const open = openRound(msg)
  if (!open?.view.tellsOnEnd) return ''
  const me = useAuthStore().user?.id
  const others = open.round.in.filter(id => id !== me)
  if (!others.length) return t('round.nobodyTold')
  const members = useChatStore().members
  const names = others.map(id => members.find(m => m.id === id)).map(m => (m ? shownName(m) : t('poll.someone')))
  return t('round.told', { count: others.length, names: nameList(names, MAX_NAMES) })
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
    title: t('round.callOffTitle'), body: sentences(whoIsTold(msg), t('round.callOffFinal')),
    confirmLabel: t('round.callOff'), cancelLabel: t('round.keep'), danger: true
  })
  if (ok) await callOff(msg)
}

/** Asks before the message of an open round is deleted. Who asked it is offered to only call it off. */
export function confirmDeleteRound(msg: Message): Promise<boolean> {
  const mine = msg.user_id === useAuthStore().user?.id
  return confirm({
    title: t('chat.deleteTitle'), body: sentences(t('round.deleteEnds'), whoIsTold(msg)),
    confirmLabel: t(mine ? 'round.deleteAnyway' : 'common.delete'), cancelLabel: t('round.keep'), danger: true,
    ...(mine ? { note: t('round.deleteNote'), alternative: { label: t('round.callOff'), run: () => { void callOff(msg) } } } : {})
  })
}
