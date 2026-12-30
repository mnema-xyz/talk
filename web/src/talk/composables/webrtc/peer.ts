import { mediaCall } from '../../../lib/media/api'
import { SOURCE_CAMERA, SOURCE_MIC, SOURCE_SCREEN, SOURCE_SCREEN_AUDIO } from '../../../lib/media/frame'
import { screenH264Profiles } from './h264Support'
import { callDtx } from './dtx'
import { enableMicDtx, publishMids, restrictVideoCodecs, tuneScreenLines } from './sdp'
import { iceServers, relayOffered } from './iceServers'
import { keepPlayersReady } from './audioPlayers'
import { attachRemoteAudio, releaseRemoteAudio } from './remoteAudio'
import { CAMERA_STREAM_PREFIX, SCREEN_AUDIO_STREAM_PREFIX, publisherId } from './streamIds'
import { announceMediaUnprotected, announceNoMediaConnection } from './mediaRoom'
import type { Cx } from './state'
import { stopCaptureWatch, syncLayers } from './layers'
import { dropMissingSenderClones } from './layerClones'
import { syncCameraLayers } from './cameraLayerSync'
import { watchDeadLines } from './deadLines'
import { bindPublishSenders, tuneBoundSenders } from './senders'
import { announceCamera } from './camera'

export function cleanupPeerConnection(cx: Cx) {
  closeConnection(cx)
  cx.voice?.forgetAnnouncedMedia()
}

function closeConnection(cx: Cx) {
  const { voice, st } = cx
  st.keeping = false
  stopCaptureWatch(cx)
  st.statsPolling.stop(voice)
  st.signalingChain = Promise.resolve()
  st.offerDrain = null
  st.pendingOffer = null
  st.activeOffer = null
  st.pendingCandidates = []
  if (st.pc) {
    try { st.pc.close() } catch (err) { void err }
    st.pc = null
  }
  voice.mediaLinked = false
  releaseRemoteAudio()
  st.audioSender = null
  st.screenSender = null
  st.cameraSender = null
  st.screenAudioSender = null
  st.layerSenders = [null, null]
  st.cameraLayerSenders = [null, null]
  st.declaredKey = ''
  st.declaredCameraKey = ''
  voice?.dropRemoteStreams()
}

function candidateKey(candidate: RTCIceCandidate): string {
  const protocol = candidate.protocol || '?'
  const type = candidate.type || '?'
  return `${protocol}/${type}`
}

function formatCandidateError(event: RTCPeerConnectionIceErrorEvent): string {
  const text = event.errorText || ''
  const url = event.url || ''
  return `${event.errorCode} ${text} ${url}`.trim()
}

const REPORTABLE_ICE_STATES = new Set(['connected', 'failed', 'disconnected'])

function createDiagnosticsReporter(cx: Cx, conn: RTCPeerConnection, diag: { candidates: Record<string, number>; errors: string[] }) {
  const { chat, st } = cx
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  return (event: string) => {
    if (st.pc !== conn) return
    chat.sendWSEvent('webrtc_diag', {
      event,
      gathering: st.pc?.iceGatheringState,
      ice: st.pc?.iceConnectionState,
      connection: st.pc?.connectionState,
      signaling: st.pc?.signalingState,
      candidates: diag.candidates,
      errors: diag.errors.slice(-5),
      ice_servers: iceServers().length,
      ua
    })
  }
}

// Connection diagnostics for the server log: what this browser gathers and
// how the connection develops (candidate types only, never addresses).
function wireIceDiagnostics(cx: Cx, conn: RTCPeerConnection) {
  const { chat, st } = cx
  const diag: { candidates: Record<string, number>; errors: string[] } = { candidates: {}, errors: [] }
  const reportDiag = createDiagnosticsReporter(cx, conn, diag)

  conn.onicecandidate = (event) => {
    if (st.pc !== conn || !event.candidate) return
    const key = candidateKey(event.candidate)
    diag.candidates[key] = (diag.candidates[key] || 0) + 1
    chat.sendWSEvent('webrtc_candidate', event.candidate.toJSON())
  }
  conn.onicecandidateerror = (event) => {
    if (st.pc !== conn) return
    diag.errors.push(formatCandidateError(event))
  }
  conn.onicegatheringstatechange = () => reportDiag('gathering')
  conn.oniceconnectionstatechange = () => {
    const state = st.pc?.iceConnectionState
    if (st.pc === conn) cx.voice.mediaLinked = state === 'connected' || state === 'completed'
    if (state && REPORTABLE_ICE_STATES.has(state)) reportDiag('ice')
    if (state === 'failed' && st.pc === conn) announceNoMediaConnection(relayOffered())
  }
}

// What the line carries, as the SFU names it. A sealed frame says what its
// sender made it for, and only a frame that agrees is opened.
function trackSource(kind: string, streamId: string | undefined) {
  if (kind === 'video') return streamId?.startsWith(CAMERA_STREAM_PREFIX) ? SOURCE_CAMERA : SOURCE_SCREEN
  return streamId?.startsWith(SCREEN_AUDIO_STREAM_PREFIX) ? SOURCE_SCREEN_AUDIO : SOURCE_MIC
}

// A remote camera or screen: shown in the room until its track ends or the SFU stops forwarding it.
function showRemoteVideo(cx: Cx, event: RTCTrackEvent, streamId: string | undefined) {
  const { voice, chat } = cx
  const stream = new MediaStream([event.track])
  const isCamera = !!streamId?.startsWith(CAMERA_STREAM_PREFIX)
  const userId = isCamera ? streamId?.slice(CAMERA_STREAM_PREFIX.length) : streamId
  let drop
  if (isCamera) {
    if (userId) voice.setUserVideoStream(userId, stream)
    drop = () => { if (userId) voice.removeUserVideoStream(userId, stream) }
  } else {
    if (userId) voice.setRemoteScreen(userId, stream)
    drop = () => { if (userId) voice.removeRemoteScreen(userId, stream) }
  }
  chat.sendWSEvent('webrtc_request_keyframe', {})

  event.track.onended = drop
  // When the SFU stops forwarding, the browser removes the track from its
  // stream instead of ending it.
  event.streams?.[0]?.addEventListener?.('removetrack', (e) => {
    if (e.track === event.track) drop()
  })
}

function handleRemoteTrack(cx: Cx, event: RTCTrackEvent) {
  // The SFU names the publishing user in the stream ID. No name, no playback.
  const streamId = event.streams?.[0]?.id
  const senderId = publisherId(streamId)
  if (!senderId) return
  if (!mediaCall().protectIncoming(event.receiver, senderId, trackSource(event.track.kind, streamId))) {
    announceMediaUnprotected()
    return
  }
  if (event.track.kind === 'audio') {
    attachRemoteAudio(cx.voice, event.track, event.streams?.[0])
  } else if (event.track.kind === 'video') {
    showRemoteVideo(cx, event, streamId)
  }
}

export function setupPeerConnection(cx: Cx) {
  cleanupPeerConnection(cx)
  return openConnection(cx)
}

/** The server does not go on with the connection I kept: what it has to say belongs to a new one. What it told of the others meanwhile stays. */
function replaceKeptConnection(cx: Cx) {
  if (!cx.st.keeping) return
  closeConnection(cx)
  openConnection(cx)
}

function openConnection(cx: Cx) {
  const { voice, chat, st } = cx
  keepPlayersReady()
  const rtcConfig: RTCConfiguration = { iceServers: iceServers() }
  if (voice?.qosHighPriority) {
    rtcConfig.dscp = true
  }
  st.pc = new RTCPeerConnection(rtcConfig)
  st.mediaEnded = false
  st.screenProfiles = screenH264Profiles()
  const conn = st.pc
  st.statsPolling.start(voice, payload => chat.sendWSEvent('webrtc_diag', payload), watchDeadLines(cx))
  wireIceDiagnostics(cx, conn)
  conn.ontrack = (event) => {
    if (st.pc !== conn) return
    handleRemoteTrack(cx, event)
  }

  // The outgoing lines (microphone, screen, camera) are the SFU's own receive
  // lines from its offer; see bindPublishSenders.
  return st.pc
}

// An SFU offer retry carries the same SDP origin line (session id and version)
// even after newly gathered ICE candidates are appended.
function offerKey(sdp: string | undefined): string {
  if (!sdp) return ''
  return sdp.split(/\r?\n/).find(line => line.startsWith('o=')) ?? sdp
}

function isDuplicateInFlightOffer(cx: Cx, key: string, generation: number, expected: RTCPeerConnection | null): boolean {
  const { st } = cx
  return st.offerDrain !== null
    && st.pendingOffer === null
    && st.activeOffer !== null
    && st.activeOffer.key === key
    && st.activeOffer.generation === generation
    && st.activeOffer.connection === expected
}

async function drainOffers(cx: Cx, isOwnDrain: () => boolean): Promise<void> {
  const { st } = cx
  try {
    while (isOwnDrain() && st.pendingOffer) {
      const next = st.pendingOffer
      st.pendingOffer = null
      st.activeOffer = { key: offerKey(next.offer.sdp), generation: next.generation, connection: next.expectedConnection }
      await applyRemoteOffer(cx, next.offer, next.generation, next.expectedConnection)
      if (!isOwnDrain()) return
      st.activeOffer = null
    }
  } finally {
    if (isOwnDrain()) {
      st.offerDrain = null
      st.activeOffer = null
    }
  }
}

// Queue only within the connection that received the offer, keeping only the
// newest waiting offer. Duplicate resends of the offer currently being answered
// are dropped; a resend arriving after the answer went out runs again.
export function handleRemoteOffer(cx: Cx, offer: RTCSessionDescriptionInit) {
  const { st } = cx
  replaceKeptConnection(cx)
  const generation = st.joinGeneration
  const expectedConnection = st.pc
  const key = offerKey(offer.sdp)
  if (isDuplicateInFlightOffer(cx, key, generation, expectedConnection)) return st.signalingChain
  st.pendingOffer = { offer, generation, expectedConnection }
  if (!st.offerDrain) {
    let drain: Promise<void> | null = null
    drain = Promise.resolve().then(() => drainOffers(cx, () => st.offerDrain === drain))
    st.offerDrain = drain
    st.signalingChain = drain
  }
  return st.signalingChain
}

/** Adds the candidates that arrived before the offer. Resolves to false once the connection is no longer current. */
async function flushQueuedCandidates(cx: Cx, conn: RTCPeerConnection, isCurrent: () => boolean) {
  const { st } = cx
  const queued = st.pendingCandidates
  st.pendingCandidates = []
  for (const candidate of queued) {
    await conn.addIceCandidate(new RTCIceCandidate(candidate)).catch(err => { void err })
    if (!isCurrent()) return false
  }
  return true
}

// A screen waiting for negotiation starts with its chosen limits already
// applied, avoiding a second encoder configuration immediately on start.
async function startWaitingScreen(cx: Cx, bound: ReturnType<typeof bindPublishSenders>, isCurrent: () => boolean) {
  const { chat, st } = cx
  const track = st.localScreenStream.value?.getVideoTracks()[0]
  if (!bound.screen || !track || !bound.fresh.screen) return true
  await bound.fresh.screen.replaceTrack(track)
  if (!isCurrent() || st.localScreenStream.value?.getVideoTracks()[0] !== track) return false
  chat.sendWSEvent('webrtc_screenshare_start', {})
  chat.sendWSEvent('webrtc_request_keyframe', {})
  return true
}

function shouldApplyOffer(cx: Cx, generation: number, expected: RTCPeerConnection | null): boolean {
  const { voice, st } = cx
  if (!voice.currentChannelId) return false
  if (generation !== st.joinGeneration) return false
  return st.pc === expected
}

function ensurePeerConnection(cx: Cx): RTCPeerConnection {
  if (!cx.st.pc) setupPeerConnection(cx)
  return cx.st.pc || setupPeerConnection(cx)
}

function prepareRemoteSdp(offerSdp: string | undefined, layerLines: number, cameraLayerLines: number, dtx: boolean, h264: readonly string[]): string {
  const raw = offerSdp || ''
  const mids = publishMids(raw, layerLines, cameraLayerLines)
  const tuned = tuneScreenLines(restrictVideoCodecs(raw), mids, h264)
  return dtx ? enableMicDtx(tuned, mids.audio) : tuned
}

function prepareTransceiverTransforms(conn: RTCPeerConnection) {
  for (const transceiver of conn.getTransceivers()) {
    mediaCall().prepareIncoming(transceiver.receiver)
  }
}

async function publishAnswer(cx: Cx, conn: RTCPeerConnection, isCurrent: () => boolean): Promise<boolean> {
  const answer = await conn.createAnswer()
  if (!isCurrent()) return false
  await conn.setLocalDescription(answer)
  if (!isCurrent()) return false
  cx.chat.sendWSEvent('webrtc_answer', answer)
  // Once the answer is sent, a later resend of the same offer means the server did not receive it and must be answered again.
  cx.st.activeOffer = null
  return true
}

async function finishOfferNegotiation(
  cx: Cx,
  bound: ReturnType<typeof bindPublishSenders>,
  isCurrent: () => boolean
): Promise<void> {
  // A camera switched on while the line was still missing goes out with this offer.
  if (bound.camera && cx.st.localCameraStream.value) announceCamera(cx)
  await tuneBoundSenders(cx, bound.fresh)
  if (!isCurrent()) return
  if (!(await startWaitingScreen(cx, bound, isCurrent))) return
  // A new connection may offer fewer layer lines: the clones of lines it lacks stop.
  dropMissingSenderClones(cx.st.layerSenders, cx.st.screenLayerClones)
  dropMissingSenderClones(cx.st.cameraLayerSenders, cx.st.cameraLayerClones)
  if (bound.fresh.layers?.length) {
    await syncLayers(cx)
  }
  if (bound.fresh.cameraLayers?.length) {
    await syncCameraLayers(cx)
  }
}

function reportNegotiationError(chat: Cx['chat'], err: unknown) {
  console.warn('[WebRTC] Offer/Answer negotiation error:', err)
  const message = err instanceof Error ? err.message : String(err)
  chat.sendWSEvent('webrtc_diag', { event: 'negotiation_error', error: message })
}

function createCurrentChecker(cx: Cx, conn: RTCPeerConnection, generation: number, channelId: string): () => boolean {
  return () => {
    if (cx.st.pc !== conn) return false
    if (cx.st.joinGeneration !== generation) return false
    return cx.voice.currentChannelId === channelId
  }
}

async function executeOfferNegotiation(
  cx: Cx,
  conn: RTCPeerConnection,
  offer: RTCSessionDescriptionInit,
  isCurrent: () => boolean
): Promise<void> {
  const layerLines = Math.max(0, cx.voice.serverScreenLayers - 1)
  const cameraLayerLines = Math.max(0, cx.voice.serverCameraLayers - 1)
  // Asked once per connection: all its offers, and all layers of a share, need the same codec.
  const h264 = await (cx.st.screenProfiles ?? [])
  if (!isCurrent()) return
  const sdp = prepareRemoteSdp(offer.sdp, layerLines, cameraLayerLines, callDtx(cx), h264)
  await conn.setRemoteDescription(new RTCSessionDescription({ type: offer.type, sdp }))
  if (!isCurrent()) return
  const bound = bindPublishSenders(cx, conn, offer.sdp || '', layerLines, cameraLayerLines)
  prepareTransceiverTransforms(conn)
  if (!(await flushQueuedCandidates(cx, conn, isCurrent))) return
  if (!(await publishAnswer(cx, conn, isCurrent))) return
  await finishOfferNegotiation(cx, bound, isCurrent)
}

async function applyRemoteOffer(
  cx: Cx,
  offer: RTCSessionDescriptionInit,
  generation: number,
  expectedConnection: RTCPeerConnection | null
) {
  if (!shouldApplyOffer(cx, generation, expectedConnection)) return
  const conn = ensurePeerConnection(cx)
  if (cx.st.activeOffer) cx.st.activeOffer.connection = conn
  const isCurrent = createCurrentChecker(cx, conn, generation, cx.voice.currentChannelId || '')

  try {
    await executeOfferNegotiation(cx, conn, offer, isCurrent)
  } catch (err) {
    if (isCurrent()) reportNegotiationError(cx.chat, err)
  }
}

export async function handleRemoteCandidate(cx: Cx, candidate: RTCIceCandidateInit) {
  const { voice, st } = cx
  if (!candidate || !voice.currentChannelId) return
  replaceKeptConnection(cx)
  const conn = st.pc
  if (!conn || !conn.remoteDescription) {
    st.pendingCandidates.push(candidate)
    return
  }
  try {
    await conn.addIceCandidate(new RTCIceCandidate(candidate))
  } catch (err) {
    if (st.pc === conn) console.warn('[WebRTC] ICE candidate error:', err)
  }
}

