// The text under a voice message, as far as this page asked for it
// (POST /api/media/{id}/voice-text). Nothing comes with a message list: a
// reader asks, the server answers with the text or says it is waiting, and the
// voice_text event brings the rest.

import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api, caughtErrorMessage } from '../shared/lib/api'
import { t } from '../i18n'
import type { ServerEventPayloads } from '../types/events'
import { isRecord } from '../types/validation'

// 'removed': the author took it away on this page. 'refused': the request failed.
export type VoiceTextState = 'waiting' | 'done' | 'none' | 'later' | 'removed' | 'refused'

export interface VoiceTextEntry {
  state: VoiceTextState
  messageId: string
  /** The text of 'done', or why the request was refused. */
  text: string
  /** Changes with everything heard about this file: an answer asked for before is then old. */
  stamp: number
}

type Answer = { state: 'waiting' | 'done' | 'none'; text?: string }

function decodeAnswer(value: unknown): Answer {
  if (!isRecord(value) || !['waiting', 'done', 'none'].includes(String(value['state'])) ||
    (value['text'] !== undefined && typeof value['text'] !== 'string')) throw new Error('invalid voice text')
  return value as Answer
}

const url = (mediaId: string) => `/api/media/${mediaId}/voice-text`
const post = (mediaId: string) => api(url(mediaId), { method: 'POST', decode: decodeAnswer })

/** A message with this file is on the page until the returned function is called; `left` hears when the last one went. */
function counted(shown: Map<string, number>, left: (mediaId: string) => void) {
  return (mediaId: string): (() => void) => {
    shown.set(mediaId, (shown.get(mediaId) ?? 0) + 1)
    return () => {
      const rest = (shown.get(mediaId) ?? 1) - 1
      if (rest) return void shown.set(mediaId, rest)
      shown.delete(mediaId)
      left(mediaId)
    }
  }
}

export const useVoiceTextStore = defineStore('voiceText', () => {
  const entries = ref(new Map<string, VoiceTextEntry>())
  // How many places show each file: those are the loaded messages.
  const shown = new Map<string, number>()
  // Off the page it is forgotten: events stop when the reader may no longer see the channel.
  const show = counted(shown, drop)
  let stamp = 0
  let round = 0

  function set(mediaId: string, messageId: string, state: VoiceTextState, text = '') {
    entries.value.set(mediaId, { state, messageId, text, stamp: ++stamp })
    return stamp
  }

  /** "Show text". */
  async function ask(mediaId: string, messageId: string) {
    const mine = set(mediaId, messageId, 'waiting')
    try {
      const answer = await post(mediaId)
      if (entries.value.get(mediaId)?.stamp === mine) set(mediaId, messageId, answer.state, answer.text)
    } catch (error) {
      if (entries.value.get(mediaId)?.stamp === mine) set(mediaId, messageId, 'refused', caughtErrorMessage(error, t('voiceMessage.text.askFailed')))
    }
  }

  /** Asks again without touching what is shown until there is an answer. */
  async function refresh(mediaId: string) {
    const before = entries.value.get(mediaId)
    if (!before) return
    const answer = await post(mediaId).catch(() => null)
    // Without an answer what is shown stays; the next event or reconnect corrects it.
    if (answer && entries.value.get(mediaId)?.stamp === before.stamp) set(mediaId, before.messageId, answer.state, answer.text)
  }

  /**
   * After a reconnect, events may be missing. What a loaded message shows as
   * waiting is asked for again, and so is a shown text (its author may have
   * removed it meanwhile), one after the other.
   */
  async function resync() {
    const mine = ++round
    const open = [...entries.value].filter(([, entry]) => entry.state === 'waiting' || entry.state === 'done')
    for (const [id] of open) if (mine === round) await refresh(id)
  }

  /** The voice_text event. It goes to everybody who sees the channel; only what was asked for here is shown. */
  function heard(event: ServerEventPayloads['voice_text']) {
    const entry = entries.value.get(event.media_id)
    if (!entry || entry.state === 'removed') return
    if (event.state === 'later' && entry.state !== 'waiting') return
    set(event.media_id, entry.messageId, event.state, event.text ?? '')
  }

  /** The author takes the text away for ever. Throws when the server refuses. */
  async function remove(mediaId: string, messageId: string) {
    await api(url(mediaId), { method: 'DELETE' })
    // Signed out, or the message went meanwhile.
    if (entries.value.has(mediaId)) set(mediaId, messageId, 'removed')
  }

  function drop(mediaId: string) {
    entries.value.delete(mediaId)
  }

  function dropMessage(messageId: string) {
    for (const [id, entry] of entries.value) if (entry.messageId === messageId) entries.value.delete(id)
  }

  function reset() {
    round++
    entries.value.clear()
  }

  return { entries, show, ask, resync, heard, remove, drop, dropMessage, reset }
})
