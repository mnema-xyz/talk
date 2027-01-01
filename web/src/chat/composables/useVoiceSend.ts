// Sends the recording that waits in a composer. Whatever refuses it (slow mode,
// a timeout, the quota, a blocked word, no network), the recording stays and
// can be sent again; its nonce keeps the server from storing it twice.
import { isApiError } from '../../shared/lib/api'
import { useDmChat } from '../../dm/composables/useDmChat'
import { useAuthStore } from '../../stores/auth'
import { useChatStore } from '../../stores/chat'
import { useLifetimeStore } from '../../stores/lifetime'
import { useToastStore } from '../../stores/toast'
import { t } from '../../i18n'
import { channelDraftKey, draftSessionAlive, getDraft, setDraft, threadDraftKey } from '../lib/drafts'
import { isRefusal, sameSender } from '../../stores/chat/voiceMessage'
import { REPEAT_SAFE_MS } from '../../stores/chat/outboxStorage'
import { dropRecording, maybeSent, recordings, sending, type VoiceRecording } from './voiceRecordings'

const draftKeyOf = (r: VoiceRecording) => (r.parentId ? threadDraftKey(r.parentId) : channelDraftKey(r.channelId))

/** The message was the answer the composer had set out: one that was left meanwhile must not offer it again. Its text stays. */
function dropAnsweredReply(recording: VoiceRecording, replyToId: string | null) {
  const uid = useAuthStore().user?.id
  const draft = uid && replyToId ? getDraft(uid, draftKeyOf(recording)) : null
  if (uid && draft?.reply?.id === replyToId) setDraft(uid, draftKeyOf(recording), { text: draft?.text ?? '', reply: null })
}

function drop({ slot, nonce }: VoiceRecording) {
  if (recordings.get(slot)?.nonce === nonce) dropRecording(slot)
}

export function useVoiceSend(told: { sent: (recording: VoiceRecording) => void; refused: (recording: VoiceRecording, error: unknown) => void }) {
  const chat = useChatStore()
  const lifetimes = useLifetimeStore()
  const toasts = useToastStore()
  const dmChat = useDmChat()

  async function send(recording: VoiceRecording, replyToId: string | null) {
    const { slot, channelId, parentId, file, peaks, nonce } = recording
    if (sending.has(nonce)) return
    // An earlier try with no answer may have arrived. Asked first: the end of a session takes the note with it.
    const triedBefore = maybeSent.has(nonce)
    // "Not sent" is said only where that is known.
    const sayGone = (refused: boolean) => toasts.error(t(refused && !triedBefore ? 'voiceRecorder.signedOut' : 'voiceRecorder.signedOutUnknown'))
    // Asked here too, for a tab that has not heard yet. It may stay on screen as it was: a recording that goes must not look sent.
    if (!draftSessionAlive()) {
      drop(recording)
      sayGone(true)
      return
    }
    const startedAt = Date.now()
    // The server has forgotten the id by now, so another try would post it a second time. Said once: the next press sends.
    if (startedAt - (maybeSent.get(nonce) ?? startedAt) > REPEAT_SAFE_MS) {
      maybeSent.delete(nonce)
      toasts.info(t('voiceRecorder.mayHaveArrived'))
      return
    }
    sending.add(nonce)
    const author = useAuthStore().user?.id
    const stillTheirs = sameSender()
    try {
      await chat.sendVoiceMessage({ channelId, parentId, replyToId, file, peaks, nonce, lifetimeSeconds: lifetimes.forChannel(slot) })
      drop(recording)
      dropAnsweredReply(recording, replyToId)
      told.sent(recording)
    } catch (error) {
      // The session ended while it was on its way, and the recording is gone. Nothing is said about it to another account.
      if (!stillTheirs()) {
        const now = useAuthStore().user?.id
        if (!now || now === author) sayGone(isRefusal(error))
        return
      }
      // An earlier try had arrived, and the message was deleted since: there is nothing left to send.
      if (isApiError(error) && error.code === 'MESSAGE_DELETED') drop(recording)
      else if (!isRefusal(error) && !maybeSent.has(nonce)) maybeSent.set(nonce, startedAt)
      told.refused(recording, error)
      toasts.error(dmChat.sendError(error, t('chat.sendFailed')))
    } finally {
      sending.delete(nonce)
    }
  }

  return { send }
}
