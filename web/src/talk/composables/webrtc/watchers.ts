import { effectScope, watch } from 'vue'
import { mediaCall } from '../../../lib/media/api'
import type { ClientEventPayloads } from '../../../types/events'
import { applyOutput, applyOutputToRemote, followOutputDevice, updateRemoteVolume } from './remoteAudio'
import { announcePaused, microphoneStaysOff, sayUnprotected } from './mediaRoom'
import type { Cx } from './state'
import { setNodeGain } from './audioMath'
import { applyAudioSettings } from './audioSettings'
import { syncCameraLayers } from './cameraLayerSync'
import { stopScreenLayerClones, syncLayers } from './layers'
import { applyScreenQuality, liveScreenAudioTrack } from './senders'
import { installDeviceChangeWatcher } from './deviceChange'
import { sendMuteState } from './joinMessage'
import { cannotTakePart } from './session'
import { installUnreadablePoll } from './unreadablePoll'
import { setGamingPttLease } from './voiceAudio'

/** `more`: what only the members' page watches; it lives as long as the rest. */
export function installWatchers(cx: Cx, more: () => void = () => {}) {
  const { voice, st } = cx
  // These watchers exist once per voice store, however many components call
  // useWebRTC(): one per caller would send the mute state and rebuild the
  // microphone several times over. They live in a detached scope, so they
  // keep running after the first caller unmounts; a new store (a new Pinia,
  // as in tests) replaces them.
  if (st.watchedStore !== voice) {
    st.watcherScope?.stop()
    st.watchedStore = voice
    followOutputDevice(voice)
    st.watcherScope = effectScope(true)
    st.watcherScope.run(() => {
      installAudioWatchers(cx)
      installMediaCallWatchers(cx)
      installUnreadablePoll(cx)
      installDeviceChangeWatcher(cx)
      more()
    })
  }
}

function installAudioWatchers(cx: Cx) {
  const { voice, st } = cx
  watch(() => voice.selectedOutputDeviceId, () => {
    applyOutputToRemote(voice)
    // The mic-test monitor.
    applyOutput(voice, st.loopbackCtx)
  })

  // Input volume: adjust the gain live; the first change away from 100 %
  // rebuilds the pipeline once to put the gain stage in.
  watch(() => voice.inputMode, () => { voice.isPttPressed = false; setGamingPttLease(st, false) }, { flush: 'sync' })
  watch(() => voice.inputVolume, (v) => {
    if (st.inputGainNode) {
      setNodeGain(st.inputGainNode, v / 100, st.audioContext?.currentTime ?? 0)
      return
    }
    if (v === 100 || !st.localAudioStream.value) return
    clearTimeout(st.inputVolumeTimer)
    st.inputVolumeTimer = setTimeout(() => applyAudioSettings(cx), 250)
  })

  watch([
    () => voice.outputVolume,
    () => voice.isDeafened,
    () => voice.userVolumes,
    () => voice.localMutedUsers,
    () => voice.streamVolumes,
    () => voice.mutedStreams
  ], () => {
    updateRemoteVolume(voice)
  })

  // The streamer's mute of their own share's sound: silence on its line.
  watch(() => voice.isScreenAudioMuted, (muted) => {
    const track = liveScreenAudioTrack(cx)
    if (track) track.enabled = !muted
  })

  // The chosen stream quality, applied to the running share.
  // New constraints on the capture do not reach its clones: the lower lines get new ones.
  watch(() => voice.screenQuality, () => { void applyScreenQuality(cx).then(() => { stopScreenLayerClones(cx); return syncLayers(cx) }) })
  // The layers viewers need: the others stop being encoded and sent.
  watch(() => voice.layersWanted, () => { void syncLayers(cx) })
  // The same for the camera's layers.
  watch(() => voice.cameraLayersWanted, () => { void syncCameraLayers(cx) })

  // In a Talk this browser cannot protect there is no microphone to unmute: the button goes back, and the notice says why.
  watch(() => voice.isMuted, (muted) => {
    if (muted || !microphoneStaysOff()) return
    voice.isMuted = true
    sayUnprotected()
  }, { flush: 'sync' })

  // Everyone sees whether I am muted or deafened.
  watch(() => [voice.isMuted, voice.isDeafened], () => sendMuteState(cx))
}

function installMediaCallWatchers(cx: Cx) {
  const { voice, chat } = cx
  const inCall = (channelId: string) => voice.currentChannelId === channelId
  mediaCall().listen({
    key: () => { if (voice.currentChannelId) chat.sendWSEvent('webrtc_request_keyframe', {}) },
    send: (channelId, { type, body }) => { if (inCall(channelId)) chat.sendWSEvent(type, { channel_id: channelId, body } as ClientEventPayloads[typeof type]) },
    reconnect: () => chat.renewConnection(),
    unanswered: () => { if (voice.currentChannelId) cannotTakePart(cx) },
    paused: announcePaused,
    verification: (verification) => { voice.mediaVerification = verification },
  })
}
