// What a message without words is, in words: a voice message or a file.
import { t } from '../../i18n'

export const hasVoice = (attachments?: readonly { voice_ms?: number }[] | null): boolean => !!attachments?.some(a => a.voice_ms !== undefined)

/** `voice` and `file` say what the message carries; '' when it carries neither. */
export function wordlessName(voice: boolean | undefined, file = true): string {
  if (voice) return t('voiceMessage.name')
  return file ? t('chat.attachment') : ''
}

/** The same for a message that is at hand with its files. */
export const wordlessOf = (msg: { attachments?: readonly { voice_ms?: number }[] | null }): string =>
  wordlessName(hasVoice(msg.attachments), !!msg.attachments?.length)
