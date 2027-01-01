import { mediaCall } from '../../../lib/media/api'
import type { Enter } from '../../../lib/media/lineMessages'
import { within } from '../../../shared/lib/within'
import type { ClientEventPayloads, SubscribeRequest } from '../../../types/events'
import { declareCameraLayers } from './cameraLayers'
import { syncCameraLayers } from './cameraLayerSync'
import { syncLayers } from './layers'
import { setupPeerConnection } from './peer'
import { waitBegan, type Heard } from './returnCall'
import { socketUp } from './socketGap'
import type { Cx } from './state'

// The voice_join: how a page takes its seat in a Talk, and again after the socket was away (doc/talk-lead.md).

/** How long the keys for a voice_join may take. They are made here, without the network. */
const ENTER_WAIT_MS = 10_000

// This page's id for the server: the same across WebSocket reconnects, so it
// can tell a takeover's victim resuming from the page that took over.
let tabIdValue: string | null = null
export function tabId(): string {
  // randomUUID only exists in secure contexts; a trusted-LAN http:// install lacks it.
  tabIdValue ??= globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36)
  return tabIdValue
}

/**
 * The media group's part of the voice_join for the connection the socket has now. A join waits for the socket: sent
 * before it is up, it would be dropped, and the call would wait for an answer forever (a Talk picked right after the
 * page loaded). Null when the join was superseded, or when this page cannot take part.
 */
export async function enterMediaGroup(
  cx: Cx,
  superseded: () => boolean,
  onWaited?: (began: Heard) => boolean,
): Promise<Enter | null> {
  const { chat } = cx
  let began: Heard | null = null
  for (;;) {
    if (!chat.isConnected) {
      began = waitBegan(began)
      await socketUp(cx)
      if (onWaited && !onWaited(began)) return null
    }
    if (superseded()) return null
    const connection = chat.reconnectCount
    const group = await within(mediaCall().enter(), ENTER_WAIT_MS, null).catch(() => null)
    if (superseded()) return null
    if (chat.isConnected && chat.reconnectCount === connection) return group
  }
}

type Join = ClientEventPayloads['voice_join']

export function sendJoin(cx: Cx, channelId: string, group: Enter, how: Pick<Join, 'takeover' | 'resume' | 'keep_media'>) {
  cx.chat.sendWSEvent('voice_join', { channel_id: channelId, media: 2, tab: tabId(), group, ...how })
  attachSubscriptions(cx)
}

/** What the network took away together with the socket comes back with it: a silent media connection goes on by itself. */
const MAY_GO_ON: ReadonlySet<RTCPeerConnectionState> = new Set(['connected', 'disconnected'])
/** For so long. Then the way it took is gone, as after a change from Wi-Fi to mobile data, and the call needs a new one. */
export const RECOVER_MS = 2500

/**
 * The join after the socket was away. The media connection does not depend on the socket: while it stands, I ask the
 * server to go on with it, and nobody hears a gap. Else, or when it has a new one instead, the page builds a new one.
 */
export function sendResume(cx: Cx, channelId: string, group: Enter) {
  const { voice, st } = cx
  // Asked before and never answered: the server may have gone on with another one meanwhile.
  const keep = !st.keeping && !st.mediaEnded && !!st.pc && MAY_GO_ON.has(st.pc.connectionState)
  if (keep) {
    st.keeping = true
    voice.forgetAnnouncedMedia()
  } else setupPeerConnection(cx)
  // resume: the server refuses it when another device took the call over meanwhile.
  sendJoin(cx, channelId, group, keep ? { resume: true, keep_media: true } : { resume: true })
  // The server took my ring down when the socket went: the next tick says again that I speak, if I still do.
  st.speakingAnnounced = false
}

/** webrtc_kept: my media connection goes on. What I switched while the socket was away the server does not know yet. */
export function goOnWithConnection(cx: Cx) {
  const { chat, st } = cx
  if (!st.keeping) return
  st.keeping = false
  st.declaredKey = st.declaredCameraKey = ''
  chat.sendWSEvent(st.localScreenStream.value ? 'webrtc_screenshare_start' : 'webrtc_screenshare_stop', {})
  const camera = st.localCameraStream.value?.getVideoTracks()[0]
  if (camera) {
    declareCameraLayers(cx, camera, st.cameraLayerSenders.some(Boolean))
    chat.sendWSEvent('webrtc_request_keyframe', { source: 'camera' })
  } else chat.sendWSEvent('webrtc_camera_stop', {})
  void syncLayers(cx)
  void syncCameraLayers(cx)
  const kept = st.pc
  setTimeout(() => {
    if (!kept || st.pc !== kept || kept.connectionState === 'connected' || !chat.isConnected) return
    st.mediaEnded = true
    chat.renewConnection()
  }, RECOVER_MS)
}

// Which video I receive is decided on the server: tell it my camera opt-outs
// and screen opt-ins after every join, and forward later changes.
function attachSubscriptions(cx: Cx) {
  const { voice, chat } = cx
  voice.setSubscriptionSink((msg: SubscribeRequest) => chat.sendWSEvent('webrtc_subscribe', msg))
  voice.resendSubscriptions()
  // The server forgot which cameras were off: ask again for what is not on screen.
  voice.resetCameraVisibility()
  sendMuteState(cx)
}

// Everyone sees whether I am muted or deafened (marks on my avatar).
export function sendMuteState(cx: Cx) {
  const { voice, chat } = cx
  if (!voice.currentChannelId) return
  chat.sendWSEvent('voice_mute_state', { muted: !!voice.isMuted, deafened: !!voice.isDeafened })
}
