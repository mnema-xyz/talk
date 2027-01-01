// The call of a guest: the same as a member's (useWebRTC), without the members' app around it. The guests' page loads
// this module when somebody hops into a Talk (guest/call), and nothing of it before.
import { useVoiceStore } from '../../stores/voice'
import { preloadCallMedia } from '../../lib/media/lazyCall'
import { recent as recentCall, track as trackCall } from '../lib/voiceSession'
import { pageCall } from './webrtc/call'
import { iceServersFrom } from './webrtc/iceServers'
import { handoverLeft, handoverOver } from './webrtc/micHandover'
import { requestMicrophone } from './webrtc/micPipeline'
import { changeMicrophone, joinVoiceChannel, leaveVoiceChannel, rejoinAfterReconnect, resumeRemoteAudio } from './webrtc/session'
import type { CallChat } from './webrtc/state'

export type { CallChat }

/** How a visit that this tab was in less than 30 seconds ago had its sound, or null: then the guest is asked first. */
export function callBefore(userId: string, channelId: string) {
  const note = recentCall()
  return note?.user === userId && note.channelId === channelId ? note : null
}

/** The next page of this tab goes on with the call: a guest who has just become a member goes back into the Talk. */
export function handOver(userId: string, channelId: string, sound: { muted: boolean, deafened: boolean }) {
  trackCall(channelId, () => ({ user: userId, ...sound }))
}

export function visitorCall(chat: CallChat, channelId: string) {
  const voice = useVoiceStore()
  // For this visit only, nothing is stored. The AI filter is some megabytes, and a guest is not shown pictures.
  if (voice.noiseMode !== 'off') voice.noiseMode = 'browser'
  voice.allCamerasOff = true
  iceServersFrom('/api/guest/webrtc/config')
  const cx = pageCall(voice, chat)
  preloadCallMedia()
  return {
    /** Null when it is not wanted any more by the time it may be opened. */
    askMicrophone: async (wanted: () => boolean) => {
      if (handoverLeft(cx.st) > 0) {
        await handoverOver(cx.st)
        if (!wanted()) return null
      }
      return requestMicrophone(cx)
    },
    /** The call has asked for its microphone and waits for it: nobody has to ask again. */
    awaitsMicrophone: () => cx.st.micAwaited.value !== null,
    /** `microphone`: one that askMicrophone gave, null to listen only, or undefined: the join opens it. auto: a guest has one Talk, nothing is moved. */
    join: (microphone?: MediaStream | null) => joinVoiceChannel(cx, channelId, { auto: true, ...(microphone === undefined ? {} : { microphone }) }),
    changeMicrophone: (microphone: MediaStream | null) => changeMicrophone(cx, microphone),
    leave: () => leaveVoiceChannel(cx),
    rejoinAfterReconnect: () => rejoinAfterReconnect(cx),
    resumeSound: () => resumeRemoteAudio(cx)
  }
}
