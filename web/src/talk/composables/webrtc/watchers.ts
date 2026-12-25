import { effectScope, onScopeDispose, watch } from 'vue'
import { mediaCall } from '../../../lib/media/api'
import { onVisibilityChange } from '../../../shared/lib/pageVisibility'
import { applyOutput, applyOutputToRemote, followOutputDevice, updateRemoteVolume } from './remoteAudio'
import { announceMediaRekeyed, queueMediaWire } from './mediaRoom'
import type { Cx } from './state'
import { setNodeGain } from './audioMath'
import { cameToFront } from './awayCall'
import { applyAudioSettings } from './audioSettings'
import { syncCameraLayers } from './cameraLayerSync'
import { stopScreenLayerClones, syncLayers } from './layers'
import { applyScreenQuality, liveScreenAudioTrack } from './senders'
import { installDeviceChangeWatcher } from './deviceChange'
import { installMediaRightsWatchers } from './mediaRights'
import { joinMediaAnew, sendMuteState } from './session'
import { installUnreadablePoll } from './unreadablePoll'
import { setGamingPttLease } from './voiceAudio'

export function installWatchers(cx: Cx) {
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
      installMediaRightsWatchers(cx)
      installDeviceChangeWatcher(cx)
      onScopeDispose(onVisibilityChange((hidden) => { if (!hidden) cameToFront(cx) }))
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

  // Everyone sees whether I am muted, deafened, or not heard while the page is not in front.
  watch(() => [voice.isMuted, voice.isDeafened, st.awayMic.marked.value], () => sendMuteState(cx))
}

function installMediaCallWatchers(cx: Cx) {
  const { voice, chat } = cx
  const call = mediaCall()
  call.onKey(() => {
    if (!voice.currentChannelId) return
    chat.sendWSEvent('webrtc_request_keyframe', {})
  })
  call.onWire((channelId, wire) => {
    queueMediaWire(channelId, wire)
  })
  call.onNotice(announceMediaRekeyed)
  call.onVerification((verification) => { voice.mediaVerification = verification })
  watch(() => voice.seatLost, () => joinMediaAnew(cx))
  // Who is listed, and who a restarted server does not list again yet. The latter only while they are known to be
  // members of the community: a ban or a deleted account reaches the member list at once and ends the wait.
  watch(() => {
    const channelId = voice.currentChannelId
    if (!channelId) return { listed: '', awaited: '' }
    return {
      listed: packIds(Object.keys(voice.channelUsers[channelId] || {})),
      awaited: packIds(Object.keys(voice.awaited).filter(id => !chat.membersUnknown && chat.members.some(member => member.id === id)))
    }
  }, (now, before) => {
    if (now.listed !== before.listed || now.awaited !== before.awaited) mediaCall().roster(unpackIds(now.listed), unpackIds(now.awaited))
  })
}

const packIds = (ids: string[]) => ids.sort().join('\0')
const unpackIds = (packed: string) => (packed ? packed.split('\0') : [])
