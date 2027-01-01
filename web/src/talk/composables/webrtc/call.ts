import type { useVoiceStore } from '../../../stores/voice'
import { lazyBrowserMediaCall } from '../../../lib/media/lazyCall'
import { installMediaCallFactory } from '../../../lib/media/api'
import { onPageLeave } from '../../lib/audioHealth'
import { closeMicrophone, recoverContext, recoverFilter } from './audioSettings'
import { stopCamera } from './camera'
import { microphoneStaysOff, onMediaUnprotected } from './mediaRoom'
import { teardownMicPipeline } from './micPipeline'
import { stopMicTest } from './micTest'
import { stopScreenShare } from './screen'
import { createRtcState, type CallChat, type Cx } from './state'
import { cleanupVoiceAudio, setGamingPttLease as setLease } from './voiceAudio'
import { installWatchers } from './watchers'

// The one call of this page, for members (useWebRTC) and for guests (guest/call).

// Tests install a double first. This only supplies the call when none is installed.
installMediaCallFactory(() => lazyBrowserMediaCall())

// Shared by everything on the page that uses the call: one call, one state.
export const rtc = createRtcState()
let leaveHooked = false

export function setGamingPttLease(pressed: boolean): void {
  setLease(rtc, pressed)
}

/** The page's call, on the voice store and on the socket and channels of `chat`. `more`: see installWatchers. */
export function pageCall(voice: ReturnType<typeof useVoiceStore>, chat: CallChat, more?: (cx: Cx) => void): Cx {
  const cx: Cx = {
    voice,
    chat,
    st: rtc,
    hooks: {
      filterFailed: (audio, model, test) => recoverFilter(cx, audio, model, test),
      contextStalled: audio => recoverContext(cx, audio)
    }
  }
  // Leaving the page (reload, navigation) takes the workers and worklets down in
  // order, instead of the browser cancelling their module imports mid-flight.
  if (!leaveHooked) {
    leaveHooked = true
    onPageLeave(() => { stopMicTest(cx); teardownMicPipeline(cx) })
  }
  onMediaUnprotected(() => {
    stopScreenShare(cx)
    stopCamera(cx)
    // Also one that is still on its way.
    closeMicrophone(cx)
    cleanupVoiceAudio(cx)
    // The button says what the notice says (watchers.ts keeps it so). Who only has to load the page anew keeps their choice.
    if (!microphoneStaysOff() || voice.isMuted) return
    voice.mutedByCall = true
    voice.isMuted = true
  })
  installWatchers(cx, () => more?.(cx))
  return cx
}

