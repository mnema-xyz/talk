import type { Message } from '../../types/domain'
import { decodeMessage } from '../../types/domain'
import { api, isApiError } from '../../shared/lib/api'
import { platform } from '../../shared/lib/platform'
import { draftSessionAlive } from '../../chat/lib/drafts'
import { useAuthStore } from '../auth'
import { useServerFeaturesStore } from '../serverFeatures'
import { assertCommunity, type Cx } from './state'
import { landSent, postWithReplyFallback } from './messagePost'
import { echoedMessage } from './outbox'

/** An upload, or the server's answer to it, may stand still for this long before the try counts as failed. */
export const VOICE_STALL_MS = 30_000
/** The desktop app hears nothing between the press and the answer, so there the limit is for the whole upload. */
export const VOICE_DESKTOP_MS = 120_000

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

/**
 * Says whether the account that is here now is still the one that pressed "send": another may have signed in, in this tab
 * or in another one, and the cookie is theirs then.
 */
export function sameSender(): () => boolean {
  const auth = useAuthStore()
  const author = auth.user?.id
  return () => draftSessionAlive() && auth.user?.id === author
}

/** One try. A line that went silent ends it; one that is only slow does not. */
async function post(send: VoiceSend, replyToId: string | null, stillTheirs: () => boolean): Promise<Message> {
  // Asked before every try: a second one goes out long after the press.
  if (!stillTheirs()) throw new Error('the session of the sender has ended')
  const abort = new AbortController()
  const limit = platform.isTrustedDesktop() ? VOICE_DESKTOP_MS : VOICE_STALL_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  const alive = () => {
    clearTimeout(timer)
    timer = setTimeout(() => abort.abort(), limit)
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
  const stillTheirs = sameSender()
  let msg: Message
  try {
    msg = await postWithReplyFallback(send.replyToId, reply => post(send, reply, stillTheirs))
  } catch (error) {
    const echoed = isRefusal(error) ? undefined : echoedMessage(cx, send.nonce)
    if (!echoed) throw error
    msg = echoed
  }
  assertCommunity(cx, community)
  landSent(cx, msg)
  return msg
}
