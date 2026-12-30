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
import { caughtErrorMessage } from '../../shared/lib/api'
import { serverOffset } from '../../shared/lib/clock'
import { t } from '../../i18n'
import { lastChoice, rememberChoice } from '../lib/roundMemory'
import { defaultChoice, roundRequest, startOf, type RoundChoice } from '../lib/rounds'
import { isCallTalk, joinableTalks } from '../lib/roundTalks'

export const UNDO_MS = 5000
/** A page that slept through its seconds (a locked phone) asks nothing when it wakes up: the moment has passed. */
const LATE_MS = 10_000

/** This member's clock, corrected to the server's, which decides what "now" is. */
export const roundNow = () => new Date(Date.now() + serverOffset.value)

/** Where a round can be asked: a text channel or the chat of a Talk, not a conversation, its call or a forum. */
function takesRounds(channel: Channel | null): boolean {
  if (!channel || (channel.type !== 'text' && channel.type !== 'voice')) return false
  return !useChatStore().isDm(channel.id) && !isCallTalk(channel.id)
}

/** The seconds before a question goes out. */
function useUndoWindow(send: (channelId: string, choice: RoundChoice) => void) {
  const waiting = shallowRef<{ channelId: string; choice: RoundChoice } | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined

  function cancel() {
    clearTimeout(timer)
    waiting.value = null
  }

  function start(channelId: string, choice: RoundChoice) {
    cancel()
    waiting.value = { channelId, choice }
    const due = Date.now() + UNDO_MS
    timer = setTimeout(() => {
      cancel()
      if (Date.now() - due > LATE_MS) useToastStore().info(t('round.slept'))
      else send(channelId, choice)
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
 * @param channel the channel on screen
 * @param canSend whether the member may write there
 * @param onAsked called once a question is posted (slow mode starts counting)
 */
export function useRoundAsk({ channel, canSend, onAsked }: { channel: () => Channel | null; canSend: () => boolean; onAsked: () => void }) {
  const chat = useChatStore()
  const auth = useAuthStore()
  const features = useServerFeaturesStore()
  const toasts = useToastStore()

  const offered = computed(() => features.has('messages.rounds') && canSend() && takesRounds(channel()))
  const talks = computed(() => (offered.value ? joinableTalks() : []))
  const formOpen = shallowRef(false)
  const busy = shallowRef(false)
  const error = shallowRef('')
  // Kept while the form is closed: a press beside it must not cost the member their words.
  const draft = reactive<RoundChoice>(defaultChoice())
  const remembered = shallowRef(lastChoice(auth.user?.id))

  /** A choice as it can be asked now: a Talk the member can no longer join is left out. */
  const usable = (choice: RoundChoice): RoundChoice => ({ ...choice, talkId: talks.value.some(c => c.id === choice.talkId) ? choice.talkId : null })
  const again = computed(() => (offered.value && remembered.value ? usable(remembered.value) : null))

  async function post(channelId: string, choice: RoundChoice, start: Date) {
    await chat.askRound(channelId, roundRequest(choice, start))
    remembered.value = { ...choice }
    rememberChoice(auth.user?.id, choice)
    onAsked()
  }

  const undo = useUndoWindow((channelId, choice) => {
    post(channelId, choice, startOf(choice.when, roundNow())).catch(err => toasts.error(caughtErrorMessage(err, t('round.askFailed'))))
  })

  function openForm() {
    if (!offered.value) return
    const here = channel()
    if (!draft.text) Object.assign(draft, usable(remembered.value ?? { ...defaultChoice(), talkId: here?.id ?? null }))
    else Object.assign(draft, usable(draft))
    error.value = ''
    formOpen.value = true
  }

  /** Asks what the form says; it stays open with the reason when the server refuses. */
  async function submit(start: Date) {
    const id = channel()?.id
    if (!id || busy.value) return
    busy.value = true
    error.value = ''
    const asked = { ...draft }
    // The member may have moved on to another channel, and even started another question there.
    const stillHere = () => formOpen.value && channel()?.id === id
    try {
      await post(id, asked, start)
      if (stillHere()) formOpen.value = false
      if (draft.text === asked.text) Object.assign(draft, defaultChoice())
    } catch (err) {
      const reason = caughtErrorMessage(err, t('round.askFailed'))
      if (stillHere()) error.value = reason
      else toasts.error(reason)
    } finally {
      busy.value = false
    }
  }

  /** Asks the same as last time, after the seconds to undo it. */
  function askAgain() {
    const id = channel()?.id
    if (id && again.value) undo.start(id, again.value)
  }

  watch(() => channel()?.id, () => {
    undo.cancel()
    formOpen.value = false
  }, { flush: 'sync' })
  watch(offered, on => { if (!on) { undo.cancel(); formOpen.value = false } })

  return { offered, talks, again, draft, formOpen, busy, error, waiting: undo.waiting, openForm, closeForm: () => { formOpen.value = false }, submit, askAgain, undoAsk: undo.cancel }
}

export type RoundAsk = ReturnType<typeof useRoundAsk>
