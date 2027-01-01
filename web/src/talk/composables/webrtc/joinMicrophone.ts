import { t } from '../../../i18n'
import { useToastStore } from '../../../stores/toast'
import { preloadNoiseSuppressor } from '../../lib/noiseSuppressor'
import { aiModel } from './audioMath'
import { withAudioSettings } from './audioNotice'
import { handoverLeft, handoverOver } from './micHandover'
import { micErrorKey, refreshAudioDevices, requestMicrophone, setupMicPipeline } from './micPipeline'
import type { Cx } from './state'

// The microphone of a join: opened, and led through the filters to the stream that is sent.

/**
 * How long a join waits for the microphone, its noise filter included, before it goes in without it. A question of the
 * browser may stay unanswered for as long as the member is elsewhere, and the seat of a reloaded page is held for 30 s.
 */
export const MIC_WAIT_MS = 5000

/** Whether the join that started as `me` (generation `gen`) was replaced, ended, or its account signed out or changed. */
export type Superseded = () => boolean

export function stopStreams(...streams: (MediaStream | null | undefined)[]) {
  for (const s of streams) {
    s?.getTracks().forEach(t => t.stop())
  }
}

/** `unwanted`: the join was replaced or the microphone closed meanwhile. */
async function captureMicrophone(cx: Cx, unwanted: () => boolean): Promise<MediaStream | null> {
  const model = aiModel(cx.voice.noiseMode)
  if (model) preloadNoiseSuppressor(model)
  if (handoverLeft(cx.st) > 0) {
    await handoverOver(cx.st)
    if (unwanted()) return null
  }
  try {
    return await requestMicrophone(cx)
  } catch (err) {
    console.warn('Microphone access denied or unavailable:', err)
    // The join goes on listen-only; say why instead of leaving the user mute.
    useToastStore().error(t(micErrorKey(err)), withAudioSettings('input-device'))
    return null
  } finally {
    // Only the settings and the device menus show the list, so no join waits for it: Firefox answers enumerateDevices only
    // while its window is in front, and a page that reloaded behind another window lost its seat waiting for that.
    void refreshAudioDevices(cx)
  }
}

/** `given`: a microphone the page asked for itself; null: this join listens only, and no microphone is opened. */
export async function prepareAudioPipeline(cx: Cx, superseded: Superseded, closed: () => boolean, given?: MediaStream | null): Promise<MediaStream | null | false> {
  const stream = given === undefined ? await captureMicrophone(cx, () => superseded() || closed()) : given
  if (superseded()) {
    stopStreams(stream)
    return false
  }
  // Closed while the browser was still opening it: the join goes on without.
  if (closed()) { stopStreams(stream); return null }
  const sendStream = stream ? await setupMicPipeline(cx, stream) : null
  if (superseded()) {
    stopStreams(sendStream, stream)
    return false
  }
  return sendStream
}
