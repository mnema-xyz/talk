// Asking "Who's in?" from the composer: the form with what the member last
// chose, and the short way that asks the same again. The short way waits a few
// seconds with an undo; nothing is sent before they are over, so leaving the
// channel or closing the page in them asks nothing.
import { computed, onScopeDispose, reactive, shallowRef, watch } from 'vue'
import type { Channel } from '../../types/domain'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useServerFeaturesStore } from '../../stores/serverFeatures'
import { useToastStore } from '../../stores/toast'
import { caughtErrorMessage, isApiError } from '../../shared/lib/api'
import { t } from '../../i18n'
import { roundNow } from '../lib/roundClock'
import { lastChoice, rememberChoice } from '../lib/roundMemory'
import { defaultChoice, draftOf, roundRequest, startOf, type RoundChoice, type RoundDraft } from '../lib/rounds'
import { isCallTalk, joinableTalks } from '../lib/roundTalks'
import { slowRuleOf, type SlowRule } from './useComposerLimits'

export const UNDO_MS = 5000
/** A page that slept through its seconds (a locked phone) asks nothing when it wakes up: the moment has passed. */
const LATE_MS = 10_000

/** Where a round can be asked: a text channel or the chat of a Talk, not a conversation, its call or a forum. */
function takesRounds(channel: Channel | null): boolean {
  if (!channel || (channel.type !== 'text' && channel.type !== 'voice')) return false
  return !useChatStore().isDm(channel.id) && !isCallTalk(channel.id)
}

/** The seconds before a question goes out. */
function useUndoWindow(send: (to: Channel, choice: RoundChoice, pressed: Date) => void) {
  const waiting = shallowRef<RoundChoice | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined

  function cancel() {
    clearTimeout(timer)
    waiting.value = null
  }

  function start(to: Channel, choice: RoundChoice) {
    cancel()
    waiting.value = choice
    // A clock time is counted from the press: "today 21:00" stays today's, though these seconds run past it.
    const pressed = roundNow()
    const due = Date.now() + UNDO_MS
    timer = setTimeout(() => {
      cancel()
      if (Date.now() - due > LATE_MS) useToastStore().info(t('round.slept'))
      else send(to, choice, pressed)
    }, UNDO_MS)
  }

  // A page that is closed can come back from the browser's memory with its timers.
  window.addEventListener('pagehide', cancel)
  onScopeDispose(() => {
    window.removeEventListener('pagehide', cancel)
    cancel()
  })
  return { waiting, start, cancel }
}

/**
 * What the member has put into the form. It is kept while the form is closed: a press beside it must not cost them their
 * words or the day they chose. As long as they changed nothing, each opening starts from what they asked last.
 */
function useRoundDraft() {
  const draft = reactive<RoundDraft>(draftOf(defaultChoice(), roundNow()))
  let untouched = JSON.stringify(draft)

  function set(choice: RoundChoice) {
    Object.assign(draft, draftOf(choice, roundNow()))
    untouched = JSON.stringify(draft)
  }
  return { draft, set, touched: () => JSON.stringify(draft) !== untouched }
}

/** Why a question was not posted, as far as the page knows: without an answer the server may still have it. */
function whyNot(error: unknown): string {
  // The plain network toast would also be held back while the connection banner is up.
  return isApiError(error) && error.status === 0 ? t('round.unanswered') : caughtErrorMessage(error, t('round.askFailed'))
}

interface AskOptions {
  /** The channel on screen. */
  channel: () => Channel | null
  /** Whether the member may write there. */
  canSend: () => boolean
  /** Called once a question is posted, with the channel it went to and the slow mode that held there: the member may be elsewhere by then. */
  onAsked: (channelId: string, slow: SlowRule) => void
}

export function useRoundAsk({ channel, canSend, onAsked }: AskOptions) {
  const chat = useChatStore()
  const auth = useAuthStore()
  const features = useServerFeaturesStore()
  const toasts = useToastStore()

  const offered = computed(() => features.has('messages.rounds') && canSend() && takesRounds(channel()))
  const talks = computed(() => (offered.value ? joinableTalks() : []))
  const formOpen = shallowRef(false)
  const busy = shallowRef(false)
  const error = shallowRef('')
  const { draft, set, touched } = useRoundDraft()
  const remembered = shallowRef(lastChoice(auth.user?.id))

  /** A choice as it can be asked now: a Talk the member can no longer join is left out. */
  const usableTalk = (id: string | null) => (talks.value.some(c => c.id === id) ? id : null)
  const usable = (choice: RoundChoice): RoundChoice => ({ ...choice, talkId: usableTalk(choice.talkId) })
  const again = computed(() => (offered.value && remembered.value ? usable(remembered.value) : null))

  async function post(to: Channel, choice: RoundChoice, start: Date) {
    const slow = slowRuleOf(to)
    await chat.askRound(to.id, roundRequest(choice, start))
    remembered.value = choice
    rememberChoice(auth.user?.id, choice)
    onAsked(to.id, slow)
  }

  const undo = useUndoWindow((to, choice, pressed) => {
    // "Now" and "in 1 hour" count from the moment it goes out.
    const from = choice.when === 'now' || choice.when === 'in1h' ? roundNow() : pressed
    post(to, choice, startOf(choice.when, from)).catch(err => toasts.error(whyNot(err)))
  })

  function openForm() {
    if (!offered.value) return
    if (touched()) draft.talkId = usableTalk(draft.talkId)
    else set(usable(remembered.value ?? { ...defaultChoice(), talkId: channel()?.id ?? null }))
    error.value = ''
    formOpen.value = true
  }

  /** Asks what the form says; it stays open with the reason when the server refuses. */
  async function submit(start: Date) {
    const to = channel()
    if (!to || busy.value) return
    busy.value = true
    error.value = ''
    const asked: RoundChoice = { text: draft.text, when: draft.when, needed: draft.needed, talkId: draft.talkId }
    // The member may have moved on to another channel, and even started another question there.
    const stillHere = () => formOpen.value && channel()?.id === to.id
    try {
      await post(to, asked, start)
      if (stillHere()) formOpen.value = false
      if (draft.text === asked.text) set(defaultChoice())
    } catch (err) {
      if (stillHere()) error.value = whyNot(err)
      else toasts.error(whyNot(err))
    } finally {
      busy.value = false
    }
  }

  /** Asks the same as last time, after the seconds to undo it. */
  function askAgain() {
    const to = channel()
    if (to && again.value) undo.start(to, again.value)
  }

  watch(() => channel()?.id, () => {
    undo.cancel()
    formOpen.value = false
  }, { flush: 'sync' })
  watch(offered, on => { if (!on) { undo.cancel(); formOpen.value = false } })

  return { offered, talks, again, draft, formOpen, busy, error, waiting: undo.waiting, openForm, closeForm: () => { formOpen.value = false }, submit, askAgain, undoAsk: undo.cancel }
}

export type RoundAsk = ReturnType<typeof useRoundAsk>
