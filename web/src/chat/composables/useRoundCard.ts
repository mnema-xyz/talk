// The round of one message as its card needs it. The server decides everything
// (round_update keeps the message current); the card adds the reader's clock,
// who they are and what they may do.
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue'
import type { ChatRound } from '../../types/rest'
import type { Message } from '../../types/domain'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { usePermissionsStore } from '../../stores/permissions'
import { useToastStore } from '../../stores/toast'
import { useVoiceStore } from '../../stores/voice'
import { useDmCall } from '../../dm/composables/useDmCall'
import { useSwapGuard } from './useSwapGuard'
import { caughtErrorMessage } from '../../shared/lib/api'
import { shownName } from '../../shared/lib/deletedUser'
import { visibleInterval } from '../../shared/lib/pageVisibility'
import { t } from '../../i18n'
import { places, roundView } from '../lib/rounds'
import { roundNow } from '../lib/roundClock'
import { confirmCallOff } from '../lib/roundEnd'
import { nameList, roundStatus } from '../lib/roundText'
import { talkInList } from '../lib/roundTalks'

const TICK_MS = 15_000
/** More names than this are a number at the end for a screen reader. */
const MAX_NAMES = 20

/** The reader's clock, moving while the card is on screen. */
function useNow() {
  const now = shallowRef(roundNow())
  let stop: (() => void) | undefined
  onMounted(() => { stop = visibleInterval(() => { now.value = roundNow() }, TICK_MS) })
  onBeforeUnmount(() => stop?.())
  return now
}

/** Who asked and who is in: the pictures with room for some, and all the names. */
function useRoundPeople(message: () => Message, round: () => ChatRound) {
  const chat = useChatStore()
  const row = computed(() => places(round().in.length, round().needed))
  const people = computed(() => round().in.map(id => {
    const member = chat.members.find(m => m.id === id)
    return { id, member: member ?? null, name: member ? shownName(member) : t('poll.someone') }
  }))
  const spoken = computed(() => [
    t('round.askedBy', { name: shownName(message()) }),
    people.value.length ? t('round.whoIsIn', { names: nameList(people.value.map(p => p.name), MAX_NAMES) }) : ''
  ].filter(Boolean).join(' '))
  return { row, shown: computed(() => people.value.slice(0, row.value.shown)), spoken }
}

/** Where it happens: named, and offered to join, only from the reader's own list of Talks. */
function useRoundTalk(round: () => ChatRound) {
  const permissions = usePermissionsStore()
  const voice = useVoiceStore()
  const call = useDmCall()
  const talk = computed(() => talkInList(round().talk_id))
  const inTalk = computed(() => !!talk.value && voice.currentChannelId === talk.value.id)
  const canJoin = computed(() => !!talk.value && !inTalk.value && permissions.canIn(talk.value.id, 'connect'))
  return { talk, inTalk, canJoin, join: () => { if (talk.value) void call.join(talk.value.id) } }
}

export function useRoundCard(message: () => Message) {
  const chat = useChatStore()
  const auth = useAuthStore()
  const permissions = usePermissionsStore()
  const toasts = useToastStore()

  const now = useNow()
  const round = computed(() => message().round as ChatRound)
  const view = computed(() => roundView(round.value, message().created_at, now.value.getTime()))
  const asked = computed(() => !!auth.user?.id && message().user_id === auth.user.id)
  const isIn = computed(() => !!auth.user?.id && round.value.in.includes(auth.user.id))
  const status = computed(() => roundStatus(round.value, view.value, { asked: asked.value, asker: shownName(message()), now: now.value.getTime() }))

  const mayAnswer = computed(() => permissions.canIn(message().channel_id, 'add_reactions'))
  const offers = computed(() => {
    const { takesAnswers, enough, soon } = view.value
    return {
      answer: takesAnswers && !asked.value && mayAnswer.value,
      blocked: takesAnswers && !asked.value && !mayAnswer.value,
      goAhead: takesAnswers && asked.value && mayAnswer.value && soon && !enough && round.value.in.length > 0,
      callOff: takesAnswers && asked.value,
      join: takesAnswers && enough && (asked.value || isIn.value)
    }
  })

  const talkState = useRoundTalk(() => round.value)
  /** Names what stands where in the row of buttons; it changes with a press, and with somebody else's yes. */
  const buttons = computed(() => JSON.stringify([offers.value, isIn.value, view.value.enough, talkState.canJoin.value, talkState.inTalk.value]))
  const swap = useSwapGuard(() => buttons.value)

  const busy = shallowRef(false)
  /** One thing at a time; a refusal says why, and the card shows what the server says meanwhile. */
  async function run(action: () => Promise<unknown>) {
    if (busy.value) return
    busy.value = true
    try {
      await action()
    } catch (err) {
      toasts.error(caughtErrorMessage(err, t('round.failed')))
    } finally {
      busy.value = false
      now.value = roundNow()
    }
  }

  return {
    round, view, isIn, status, offers, busy, now,
    ...useRoundPeople(message, () => round.value), ...talkState, buttons, swap,
    answer: () => run(() => chat.answerRound(message().channel_id, message().id, !isIn.value)),
    goAhead: () => run(() => chat.goAheadWithRound(message().channel_id, message().id)),
    callOff: () => run(() => confirmCallOff(message()))
  }
}
