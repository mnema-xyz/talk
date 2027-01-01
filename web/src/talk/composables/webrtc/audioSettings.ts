import { micWanted, setMicTrackEnabled } from '../../lib/micEnable'
import { useToastStore } from '../../../stores/toast'
import { t } from '../../../i18n'
import { preloadNoiseSuppressor } from '../../lib/noiseSuppressor'
import type { NoiseModel } from '../../lib/dfn/dfnTypes'
import type { Cx } from './state'
import { micErrorKey, requestMicrophone, setupMicPipeline, teardownMicPipeline } from './micPipeline'
import { startMicTest } from './micTest'
import { aiModel } from './audioMath'
import { noticeOnce, withAudioSettings } from './audioNotice'
import { mediaUnprotected } from './mediaRoom'
import { retryBlockedAudio } from './remoteAudio'
import { activeAudioTrack, applyQos } from './senders'
import { startSpeakingDetection, stopSpeakingDetection } from './voiceAudio'

function targetAudioContext(st: Cx['st'], test: boolean): AudioContext | null {
  return test ? st.testAudioContext : st.audioContext
}

function reapplyDegradedFilter(cx: Cx, test: boolean) {
  const { voice, st } = cx
  if (test) {
    if (voice.isMicTesting) startMicTest(cx).catch(() => {})
    return
  }
  if (st.localAudioStream.value && voice.currentChannelId) {
    applyAudioSettings(cx).catch(() => {})
  }
}

export function recoverFilter(cx: Cx, ctx: AudioContext, model: NoiseModel, test = false) {
  const { st } = cx
  if (targetAudioContext(st, test) !== ctx || st.failedAIModel === model) return
  st.failedAIModel = model
  useToastStore().info(t('audio.filterDegraded'), withAudioSettings('noise'))
  // Allow the current setup to finish before acquiring the native fallback.
  // The old downstream mute/gate remains active throughout this transition.
  setTimeout(() => {
    if (targetAudioContext(st, test) !== ctx) return
    reapplyDegradedFilter(cx, test)
  }, 0)
}

/**
 * The audio context did not start rendering (no audio output device, or the
 * browser holds it back until a gesture). Whatever is routed through it is
 * silent, so the call is rebuilt around it: no AI filter, the capture sent as
 * it is, the gate open (see voiceAudio).
 */
export function recoverContext(cx: Cx, ctx: AudioContext) {
  const { voice, st } = cx
  if (st.audioContext !== ctx) return
  restoreWhenRunning(cx, ctx)
  if (st.contextStalled) return
  console.warn('[WebRTC] The audio context did not start; sending the microphone around it')
  st.contextStalled = true
  const model = aiModel(voice.noiseMode)
  if (model) st.failedAIModel = model
  noticeOnce('audio.engineStalled', 'output-device')
  setTimeout(() => {
    if (st.audioContext !== ctx) return
    reapplyDegradedFilter(cx, false)
  }, 0)
}

// A context that only waited for a gesture runs eventually, and the call then
// gets its AI filter and input volume back. The rebuilt call's own context is
// watched the same way.
function restoreWhenRunning(cx: Cx, ctx: AudioContext) {
  const { voice, st } = cx
  const onChange = () => {
    if (st.audioContext !== ctx) { ctx.removeEventListener('statechange', onChange); return }
    if (ctx.state !== 'running') return
    ctx.removeEventListener('statechange', onChange)
    st.contextStalled = false
    const model = aiModel(voice.noiseMode)
    if (model && st.failedAIModel === model) st.failedAIModel = null
    reapplyDegradedFilter(cx, false)
  }
  ctx.addEventListener('statechange', onChange)
}

// Applies changed input settings (device, AGC, noise suppression, echo
// cancellation). In a call the mic is re-acquired and swapped into the
// running connection without renegotiation; otherwise the mic test restarts.
// Runs are serialized: two overlapping swaps would each tear down the
// other's pipeline. A browser question for the microphone may never be
// answered, so a newer change ends an earlier run's wait for it.
export function applyAudioSettings(cx: Cx) {
  const { st } = cx
  if (!st.localAudioStream.value && !st.audioSettingsBusy) {
    return applyQos(cx).then(() => startMicTest(cx))
  }
  st.audioSettingsBusy++
  st.audioSettingsSupersede?.()
  let outdated = false
  const superseded = new Promise<void>(resolve => { st.audioSettingsSupersede = () => { outdated = true; resolve() } })
  const run = st.audioSettingsChain.then(() => swapMicrophone(cx, superseded, () => outdated))
  st.audioSettingsChain = run.catch(() => {}).finally(() => { st.audioSettingsBusy-- })
  return run
}

async function acquireMicrophone(cx: Cx, outdated: () => boolean): Promise<MediaStream | null> {
  try {
    const stream = await requestMicrophone(cx)
    if (!outdated()) return stream
    stopMediaTracks(stream)
    return null
  } catch (err) {
    // A late answer to a question nobody waits for any more is not news.
    if (outdated()) return null
    console.warn('Could not switch microphone:', err)
    // The running microphone stays; the user learns the new one was not applied.
    useToastStore().error(t(micErrorKey(err)), withAudioSettings('input-device'))
    return null
  }
}

function stopMediaTracks(stream?: MediaStream | null) {
  stream?.getTracks().forEach(t => t.stop())
}

function teardownCurrentAudio(cx: Cx) {
  const { st } = cx
  stopSpeakingDetection(cx)
  const old = st.localAudioStream.value
  teardownMicPipeline(cx)
  stopMediaTracks(old)
}

async function installSwappedTrack(cx: Cx, sendStream: MediaStream) {
  const { voice, st } = cx
  const track = sendStream.getAudioTracks()[0]
  // Closed like the speaking gate would have it until its first tick.
  setMicTrackEnabled(track, micWanted(voice), voice)
  st.localAudioStream.value = sendStream
  voice.localAudioStream = sendStream
  const outgoing = activeAudioTrack(cx)
  if (st.audioSender && outgoing) {
    await st.audioSender.replaceTrack(outgoing).catch(() => {})
  }
  startSpeakingDetection(cx)
}

function forgetMicrophone(cx: Cx) {
  const { voice, st } = cx
  st.localAudioStream.value = null
  voice.localAudioStream = null
  voice.currentInputLevel = 0
  st.audioSender?.replaceTrack(null).catch(() => {})
}

/** Answers from now on whether the microphone was closed since this was called. */
export function closedFromHere({ st }: Cx): () => boolean {
  const before = st.micClosings
  return () => st.micClosings !== before
}

/** The call goes on without the microphone: it is closed, and nothing is sent any more. */
export function closeMicrophone(cx: Cx) {
  cx.st.micClosings++
  const onCall = cx.st.localAudioStream.value
  // Also one that a join has set up and not yet put onto the call.
  teardownCurrentAudio(cx)
  if (onCall) forgetMicrophone(cx)
}

// The new pipeline could not be built after the old one was released: the
// call must not keep an ended track that looks alive.
function dropMicrophone(cx: Cx) {
  forgetMicrophone(cx)
  useToastStore().error(t('voice.micLost'), withAudioSettings('input-device'))
}

async function swapMicrophone(cx: Cx, superseded: Promise<void>, outdated: () => boolean) {
  const { voice, st } = cx
  await applyQos(cx)
  if (!st.localAudioStream.value || outdated()) return
  const gen = st.joinGeneration
  // An AI model downloads before the live microphone is released, so the call
  // is not silent while it loads.
  const model = aiModel(voice.noiseMode)
  const ready = Promise.all([acquireMicrophone(cx, outdated), model ? preloadNoiseSuppressor(model) : undefined])
  // One that arrived before its run was given up, while the model still loaded, must not stay open.
  void ready.then(([late]) => { if (outdated()) stopMediaTracks(late) })
  const [stream] = await Promise.race([ready, superseded.then(() => [null])])
  if (!stream) return
  if (gen !== st.joinGeneration || !st.localAudioStream.value) {
    stopMediaTracks(stream)
    return
  }
  teardownCurrentAudio(cx)
  const sendStream = await setupMicPipeline(cx, stream)
  if (gen !== st.joinGeneration) {
    stopMediaTracks(sendStream)
    stopMediaTracks(stream)
    return
  }
  if (!sendStream) {
    stopMediaTracks(stream)
    dropMicrophone(cx)
    return
  }
  await installSwappedTrack(cx, sendStream)
}

/** Says that the call waits for its microphone, once it has waited for `quietMs`; the answer takes the notice down. */
function waitingNotice(quietMs: number): () => void {
  const toasts = useToastStore()
  let notice: number | null = null
  const show = () => { notice = toasts.info(t('voice.micPending'), { duration: 0 }) }
  const timer = quietMs > 0 ? setTimeout(show, quietMs) : undefined
  if (timer === undefined) show()
  return () => {
    clearTimeout(timer)
    if (notice !== null) toasts.dismiss(notice)
  }
}

/**
 * The microphone of a join that went in without it (MIC_WAIT_MS in joinMicrophone.ts, or micHandover.ts). The page says
 * that it waits, and the microphone goes onto the call as soon as the browser gives it; the lines of the call are there
 * without it.
 */
export async function attachLateMicrophone(cx: Cx, capture: Promise<MediaStream | null | false>, quietMs = 0) {
  const { voice, st } = cx
  const arrived = waitingNotice(quietMs)
  st.micAwaited.value = arrived
  try {
    const stream = await capture
    // Nothing came, or the member left meanwhile and the capture has been let go.
    if (!stream) return
    // The member was told that it stays off.
    if (mediaUnprotected()) {
      stopMediaTracks(stream)
      closeMicrophone(cx)
      return
    }
    await installSwappedTrack(cx, stream)
    st.pushToTalk.attach(voice)
    retryBlockedAudio(voice)
  } catch (err) {
    console.warn('The microphone could not be set up:', err)
    useToastStore().error(t(micErrorKey(err)), withAudioSettings('input-device'))
  } finally {
    arrived()
    // Another join may wait for its own by now.
    if (st.micAwaited.value === arrived) st.micAwaited.value = null
  }
}
