import type { Message } from '../../types/domain'
import { decodeMessage } from '../../types/domain'
import { api, isApiError } from '../../shared/lib/api'
import { draftSessionAlive } from '../../chat/lib/drafts'
import { useServerFeaturesStore } from '../serverFeatures'
import { assertCommunity, type Cx } from './state'
import { landSent, postWithReplyFallback } from './messagePost'
import { echoedMessage } from './outbox'

/** An upload, or the server's answer to it, may stand still for this long before the try counts as failed. */
export const VOICE_STALL_MS = 30_000

export interface VoiceSend {
  channelId: string
  parentId: string | null
  replyToId: string | null
  file: Blob
  peaks: string
  /** The same for every try, so the server stores the recording once. */
  nonce: string
  lifetimeSeconds: number
}

function voiceForm(send: VoiceSend, replyToId: string | null): FormData {
  const form = new FormData()
  form.append('peaks', send.peaks)
  if (send.parentId) form.append('parent_id', send.parentId)
  if (replyToId) form.append('reply_to_id', replyToId)
  // Only a server that lists messages.lifetime has such messages.
  if (send.lifetimeSeconds > 0 && useServerFeaturesStore().has('messages.lifetime')) form.append('lifetime_seconds', String(send.lifetimeSeconds))
  form.append('file', send.file, 'voice.webm')
  return form
}

/** One try. A line that went silent ends it; one that is only slow does not. */
async function post(send: VoiceSend, replyToId: string | null): Promise<Message> {
  // Asked before every try: another account may have signed in since the first, and the cookie is theirs then.
  if (!draftSessionAlive()) throw new Error('the session of this tab has ended')
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const alive = () => {
    clearTimeout(timer)
    timer = setTimeout(() => abort.abort(), VOICE_STALL_MS)
  }
  alive()
  try {
    // The nonce stands in the address: the server looks for it before it reads or refuses anything.
    return await api(`/api/channels/${send.channelId}/voice-messages?nonce=${send.nonce}`, {
      method: 'POST', form: voiceForm(send, replyToId), decode: decodeMessage, signal: abort.signal, onUploadProgress: alive
    })
  } finally {
    clearTimeout(timer)
  }
}

/** The server itself said no; anything else (no answer, an error of a proxy) says nothing about what it stored. */
export const isRefusal = (error: unknown) => isApiError(error) && error.status >= 400 && error.status < 500

/** Sends a recording. When the answer was lost but the server already announced the message, it is sent. */
export async function sendVoiceMessage(cx: Cx, send: VoiceSend): Promise<Message> {
  const community = cx.cs.communityGeneration
  let msg: Message
  try {
    msg = await postWithReplyFallback(send.replyToId, reply => post(send, reply))
  } catch (error) {
    const echoed = isRefusal(error) ? undefined : echoedMessage(cx, send.nonce)
    if (!echoed) throw error
    msg = echoed
  }
  assertCommunity(cx, community)
  landSent(cx, msg)
  return msg
}
