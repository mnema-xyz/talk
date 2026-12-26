import { useVoiceStore } from '../../stores/voice'
import { useChatStore } from '../../stores/chat'
import { preloadCallMedia } from '../../lib/media/lazyCall'
import type { StreamQuality } from '../lib/streamQuality'
import { applyAudioSettings } from './webrtc/audioSettings'
import { pageCall, rtc, setGamingPttLease } from './webrtc/call'
import { installMediaRightsWatchers } from './webrtc/mediaRights'
import { refreshAudioDevices } from './webrtc/micPipeline'
import { startMicTest, stopMicTest, toggleMicTest } from './webrtc/micTest'
import { getScreenCaptureSettings, getScreenSendStats, replaceScreenShare, startScreenShare, stopScreenShare, toggleScreenShare } from './webrtc/screen'
import { startCamera, stopCamera, toggleCamera, restartCamera } from './webrtc/camera'
import { joinVoiceChannel, leaveVoiceChannel, rejoinAfterReconnect, resumeRemoteAudio, resumeVoiceSession } from './webrtc/session'

export { preloadCallMedia, setGamingPttLease }
export { CAPTURE_POLL_MS, CAPTURE_SETTLE_MS } from './webrtc/layers'
export { CAMERA_MAX_BITRATE, SCREEN_MAX_BITRATE, screenAudioConstraints } from './webrtc/senderTuning'

/** The call of the members' page. */
export function useWebRTC() {
  const cx = pageCall(useVoiceStore(), useChatStore(), installMediaRightsWatchers)

  return {
    localAudioStream: rtc.localAudioStream,
    localScreenStream: rtc.localScreenStream,
    localCameraStream: rtc.localCameraStream,
    refreshAudioDevices: () => refreshAudioDevices(cx),
    startMicTest: () => startMicTest(cx),
    stopMicTest: () => stopMicTest(cx),
    toggleMicTest: () => toggleMicTest(cx),
    joinVoiceChannel: (channelId: string) => joinVoiceChannel(cx, channelId),
    leaveVoiceChannel: () => leaveVoiceChannel(cx),
    rejoinAfterReconnect: () => rejoinAfterReconnect(cx),
    applyAudioSettings: () => applyAudioSettings(cx),
    startScreenShare: (quality?: StreamQuality) => startScreenShare(cx, quality),
    replaceScreenShare: () => replaceScreenShare(cx),
    stopScreenShare: () => stopScreenShare(cx),
    toggleScreenShare: () => toggleScreenShare(cx),
    getScreenSendStats: () => getScreenSendStats(cx),
    getScreenCaptureSettings: () => getScreenCaptureSettings(cx),
    startCamera: () => startCamera(cx),
    stopCamera: () => stopCamera(cx),
    toggleCamera: () => toggleCamera(cx),
    restartCamera: () => restartCamera(cx),
    resumeVoiceSession: () => resumeVoiceSession(cx),
    resumeRemoteAudio: () => resumeRemoteAudio(cx)
  }
}
