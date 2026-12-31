import type { Cx } from './state'
import { uploadMedia } from './messageActions'
import { uploadThreadMedia } from './threads'
import { sendVoiceMessage } from './voiceMessage'

/** The store actions whose message carries a file sent with it. */
export function fileActions(cx: Cx) {
  const bind = <A extends unknown[], R>(fn: (cx: Cx, ...args: A) => R) => (...args: A): R => fn(cx, ...args)
  return {
    uploadMedia: bind(uploadMedia),
    uploadThreadMedia: bind(uploadThreadMedia),
    sendVoiceMessage: bind(sendVoiceMessage)
  }
}
