// Guests waiting behind a link that asks ("Ask me"). The server repeats an open
// question about every 10 s under the same id, so an id is one question.
import { defineStore } from 'pinia'
import { onScopeDispose, ref } from 'vue'
import { api, caughtErrorMessage, isApiError } from '../shared/lib/api'
import { isQuiet } from '../shared/lib/presence'
import { playSoundEffect } from '../talk/lib/soundEffects'
import { t } from '../i18n'
import { useAuthStore } from './auth'
import { useToastStore } from './toast'
import type { ServerEventShapes } from '../types/eventShapes'

export type GuestQuestion = ServerEventShapes['guest_request']

/** A question nobody repeated for this long is over, even if its end was missed. */
export const QUESTION_SILENCE_MS = 35_000

export const useGuestRequestsStore = defineStore('guestRequests', () => {
  const questions = ref<GuestQuestion[]>([])
  const answering = ref<Record<string, boolean>>({})
  /** When a question last came or left: the page moved under the finger. */
  const shiftedAt = ref(0)
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  function drop(id: string) {
    clearTimeout(timers.get(id))
    timers.delete(id)
    delete answering.value[id]
    if (!questions.value.some(q => q.id === id)) return
    questions.value = questions.value.filter(q => q.id !== id)
    shiftedAt.value = Date.now()
  }

  function heard(question: GuestQuestion) {
    clearTimeout(timers.get(question.id))
    timers.set(question.id, setTimeout(() => drop(question.id), QUESTION_SILENCE_MS))
    if (questions.value.some(q => q.id === question.id)) {
      questions.value = questions.value.map(q => (q.id === question.id ? question : q))
      return
    }
    questions.value = [...questions.value, question]
    shiftedAt.value = Date.now()
    if (!isQuiet(useAuthStore().user?.presence)) playSoundEffect('message')
  }

  async function answer(id: string, allow: boolean) {
    if (answering.value[id]) return
    answering.value[id] = true
    try {
      await api(`/api/guest-requests/${encodeURIComponent(id)}`, { method: 'POST', json: { allow } })
      drop(id)
    } catch (e) {
      useToastStore().error(caughtErrorMessage(e, t('guestDoor.answerFailed')))
      // Somebody was quicker. Anything else keeps the question until the server ends it.
      if (isApiError(e) && e.status === 404) drop(id)
      else delete answering.value[id]
    }
  }

  function reset() {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    questions.value = []
    answering.value = {}
    shiftedAt.value = 0
  }
  onScopeDispose(reset)

  return { questions, answering, shiftedAt, heard, done: drop, answer, reset }
})
