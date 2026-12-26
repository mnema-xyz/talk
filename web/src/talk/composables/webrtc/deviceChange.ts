import { onScopeDispose, watch } from 'vue'
import { applyAudioSettings } from './audioSettings'
import { refreshAudioDevices } from './micPipeline'
import { allowReturn, goneFor, serverHeard, TAKE_UP_MS } from './returnCall'
import type { Cx } from './state'

/** The microphone in use ended: the device was unplugged or taken away. */
function microphoneEnded({ st }: Cx): boolean {
  return microphoneTrack(st)?.readyState === 'ended'
}

function microphoneTrack(st: Cx['st']): MediaStreamTrack | undefined {
  return (st.rawMicStream ?? st.localAudioStream.value)?.getAudioTracks()[0]
}

/**
 * Captures again for a call whose microphone ended; a muted member stays muted
 * and a failure says so (applyAudioSettings). The device list and the track
 * report the same loss, so only one capture runs at a time. The rule of time
 * holds (returnCall): a call that is over is left to it, and one gone for
 * minutes is muted first.
 */
function recapturer(cx: Cx) {
  let running = false
  return () => {
    if (running || !cx.voice.currentChannelId || !cx.st.localAudioStream.value || !microphoneEnded(cx)) return
    const since = serverHeard()
    if (goneFor(since) > TAKE_UP_MS) return
    allowReturn(cx, since, true, () => {})
    running = true
    void applyAudioSettings(cx).catch(() => {}).finally(() => { running = false })
  }
}

/**
 * The browser ends a microphone by itself, after the computer slept for a few
 * seconds say, with no change to the device list. A track this client stopped
 * does not fire "ended", and one that was replaced is not the one in use.
 */
function watchMicrophoneEnd({ st }: Cx, recapture: () => void) {
  watch(() => st.localAudioStream.value, () => {
    microphoneTrack(st)?.addEventListener('ended', recapture, { once: true })
  }, { immediate: true })
}

/**
 * The device list changed (a headset was plugged in or pulled out). The lists
 * in the audio settings follow, and a call whose microphone is gone captures
 * again: the capture falls back to the default device and says so
 * (requestMicrophone), instead of leaving the member with a mic that looks
 * open and sends silence.
 */
export function installDeviceChangeWatcher(cx: Cx) {
  const recapture = recapturer(cx)
  watchMicrophoneEnd(cx, recapture)
  const devices = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices
  if (!devices?.addEventListener) return
  const onChange = () => {
    void refreshAudioDevices(cx)
    recapture()
  }
  devices.addEventListener('devicechange', onChange)
  onScopeDispose(() => devices.removeEventListener('devicechange', onChange))
}
