import { onScopeDispose } from 'vue'
import { onVisibilityChange } from '../../../shared/lib/pageVisibility'
import { applyAudioSettings } from './audioSettings'
import { refreshAudioDevices } from './micPipeline'
import type { Cx } from './state'

/** The microphone in use ended: the device was unplugged or taken away. */
function microphoneEnded({ st }: Cx): boolean {
  const track = (st.rawMicStream ?? st.localAudioStream.value)?.getAudioTracks()[0]
  return track?.readyState === 'ended'
}

/**
 * The device list changed (a headset was plugged in or pulled out). The lists
 * in the audio settings follow, and a call whose microphone is gone captures
 * again: the capture falls back to the default device and says so
 * (requestMicrophone), instead of leaving the member with a mic that looks
 * open and sends silence. The same when the page comes back in front.
 */
export function installDeviceChangeWatcher(cx: Cx) {
  const captureAgain = () => {
    if (cx.voice.currentChannelId && cx.st.localAudioStream.value && microphoneEnded(cx)) void applyAudioSettings(cx)
  }
  // A phone may also end the capture for good while the page is not in front.
  onScopeDispose(onVisibilityChange((hidden) => { if (!hidden) captureAgain() }))
  const devices = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices
  if (!devices?.addEventListener) return
  const onChange = () => {
    void refreshAudioDevices(cx)
    captureAgain()
  }
  devices.addEventListener('devicechange', onChange)
  onScopeDispose(() => devices.removeEventListener('devicechange', onChange))
}
