import { watch } from 'vue'
import { useStage } from '../useStage'
import { stopCamera } from './camera'
import { stopScreenShare } from './screen'
import type { Cx } from './state'

/**
 * What the member may send follows the server's decision for the whole call,
 * not only while the Talk view with its control bar is on screen: without
 * Speak (or, in a Stage, talk power) the microphone is muted, and without Video
 * the camera and the screen share stop. The server drops those media anyway;
 * this keeps the member's own state and the others' view in step with it.
 */
export function installMediaRightsWatchers(cx: Cx) {
  const { voice } = cx
  const stage = useStage(() => voice.currentChannelId)
  stage.muteWhenSilenced(() => voice.isConnected)
  watch(() => voice.isConnected && !stage.canVideo.value, noVideo => {
    if (!noVideo) return
    if (voice.isCameraOn) stopCamera(cx)
    if (voice.isScreenSharing) stopScreenShare(cx)
  }, { immediate: true })
}
