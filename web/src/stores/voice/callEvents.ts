// What the server's events of a Talk do on this page: the voice store follows the room, and the call gets what is its own.
// Members get them through the chat store (stores/chat/events.ts), guests through their own page (guest/call).
import type { ServerEventPayloads, ServerEventType } from '../../types/events'
import type { ServerBodies } from '../../lib/media/lineMessages'
import type { WebRTCHandlers } from '../chat/state'
import { pingAnswered, type SocketState } from '../socket'
import type { VoiceStore } from '../voice'

export interface CallEventCx {
  voiceStore: VoiceStore
  cs: { webrtc: WebRTCHandlers | null; socket: SocketState }
}

type Payload<K extends ServerEventType> = ServerEventPayloads[K]

/** server_info: how many layers of a picture this server takes; the lines of the call follow from it. */
export function noteServerLayers(voice: VoiceStore, p: Payload<'server_info'>) {
  voice.serverScreenLayers = p?.screen_layers ?? 0
  voice.serverCameraLayers = p?.camera_layers ?? 0
}

/** The media group of my Talk, ordered by the server (doc/talk-lead.md). */
function mediaGroupHandlers() {
  const pass = <K extends keyof ServerBodies>(type: K) => ({ cs }: CallEventCx, p: Payload<K>) => { cs.webrtc?.onMediaGroup(type, p) }
  return {
    media_room: pass('media_room'), media_refused: pass('media_refused'), media_seat: pass('media_seat'), media_lead: pass('media_lead'),
    media_commit: pass('media_commit'), media_proposal: pass('media_proposal'), media_beat: pass('media_beat'), media_later: pass('media_later'),
  }
}

export const CALL_HANDLERS = {
  pong: ({ cs, voiceStore }, p) => {
    cs.socket.lastPongAt = Date.now()
    if (!p?.t) return
    const sentAt = pingAnswered(cs.socket, p.t)
    if (sentAt !== null) cs.webrtc?.onAnswered(sentAt)
    voiceStore.recordPing(Date.now() - p.t)
  },
  webrtc_offer: ({ cs }, p) => { void cs.webrtc?.onOffer(p) },
  webrtc_candidate: ({ cs }, p) => { void cs.webrtc?.onCandidate(p) },
  webrtc_kept: ({ cs }, p) => { cs.webrtc?.onKept(p) },
  ...mediaGroupHandlers(),
  voice_snapshot: ({ voiceStore }, p) => voiceStore.setVoiceSnapshot(p),
  voice_state_update: ({ voiceStore }, p) => voiceStore.handleVoiceStateUpdate(p),
  voice_rooms: ({ voiceStore }, p) => voiceStore.setVoiceRooms(p),
  voice_speaking: ({ voiceStore }, p) => voiceStore.handleSpeakingEvent(p),
  voice_mute_state: ({ voiceStore }, p) => voiceStore.handleMuteState(p),
  // An admin removed me from voice, or the server refused a join; the call ends locally.
  voice_kicked: ({ cs, voiceStore }, p) => {
    if (cs.webrtc) cs.webrtc.onKicked(p)
    else if (voiceStore.currentChannelId) voiceStore.disconnect()
  }
} satisfies { [K in ServerEventType]?: (cx: CallEventCx, p: Payload<K>) => void }
