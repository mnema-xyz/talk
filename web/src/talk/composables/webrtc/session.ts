import * as voiceSession from '../../lib/voiceSession'
import { micWanted, setMicTrackEnabled } from '../../lib/micEnable'
import { preloadNoiseSuppressor } from '../../lib/noiseSuppressor'
import { useToastStore } from '../../../stores/toast'
import { myUserId } from '../../../stores/voice/state'
import { useAuthStore } from '../../../stores/auth'
import { usePermissionsStore } from '../../../stores/permissions'
import { mediaCall } from '../../../lib/media/api'
import { t } from '../../../i18n'
import { within } from '../../../shared/lib/within'
import type { SubscribeRequest, ServerEventPayloads } from '../../../types/events'
import { iceServersExpired, loadIceServersWithin } from './iceServers'
import { withAudioSettings } from './audioNotice'
import { attachLateMicrophone } from './audioSettings'
import { callLostAway } from './awayCall'
import { cancelPendingLobby, isLobby, joinViaLobby, lobbyMoved, lobbyRefused } from './lobby'
import { resumeRemoteAudio as resumeRemotePlayback } from './remoteAudio'
import { closeMediaRoom, mediaConnectionAnnounced, openMediaRoom, resetMediaAnnouncements } from './mediaRoom'
import type { Cx } from './state'
import { announceTakenOver, askTakeover } from './takeover'
import { aiModel } from './audioMath'
import { stopCamera } from './camera'
import { micErrorKey, refreshAudioDevices, requestMicrophone, setupMicPipeline } from './micPipeline'
import { stopMicTest } from './micTest'
import { sealingRefusal } from './sealing'
import { cleanupPeerConnection, handleRemoteCandidate, handleRemoteOffer, setupPeerConnection } from './peer'
import { stopScreenShare } from './screen'
import { socketUp } from './socketGap'
import { cleanupVoiceAudio, startSpeakingDetection } from './voiceAudio'

function registerSignalingHandlers(cx: Cx) {
  const { voice, chat } = cx
  chat.setWebRTCHandlers({
    onOffer: offer => handleRemoteOffer(cx, offer),
    onCandidate: candidate => handleRemoteCandidate(cx, candidate),
    onKicked: payload => handleKicked(cx, payload),
    onTalkMoved: payload => lobbyMoved(cx, payload),
    onMedia(payload) {
      if (payload.channel_id !== voice.currentChannelId) return
      mediaCall().receive(payload.user_id, payload.wire)
    }
  })
}

function startMediaCall({ voice }: Cx, channelId: string) {
  const mediaUser = useAuthStore().user?.id
  if (mediaUser) {
    mediaCall().start(channelId, mediaUser)
    // Whoever the Talk already lists (also members whose reload is still in
    // its grace period): the group must not take the room for empty and
    // found its own before the roster changes for the first time.
    mediaCall().roster(Object.keys(voice.channelUsers[channelId] || {}))
  }
}

/**
 * The server gave my seat up while my connection was gone (stores/voice/awaited.ts): the group goes on without me,
 * so the call drops its keys and joins it anew. The first list says so, before the offer whose lines the new call arms.
 */
export function joinMediaAnew(cx: Cx) {
  const { voice, st } = cx
  // A join that is not sent yet has started its own call.
  if (voice.currentChannelId && st.joinPendingGen !== st.joinGeneration) startMediaCall(cx, voice.currentChannelId)
}

async function captureMicrophone(cx: Cx): Promise<MediaStream | null> {
  const model = aiModel(cx.voice.noiseMode)
  if (model) preloadNoiseSuppressor(model)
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

function canJoinVoiceChannel(cx: Cx, channelId: string): boolean {
  if (!usePermissionsStore().canIn(channelId, 'connect')) {
    useToastStore().error(t('talk.noConnect'))
    return false
  }
  return !(channelId === cx.voice.currentChannelId && cx.st.localAudioStream.value)
}

function stopStreams(...streams: (MediaStream | null | undefined)[]) {
  for (const s of streams) {
    s?.getTracks().forEach(t => t.stop())
  }
}

/**
 * How long a join waits for the microphone, its noise filter included, before it goes in without it. A question of the
 * browser may stay unanswered for as long as the member is elsewhere, and the seat of a reloaded page is held for 30 s.
 */
export const MIC_WAIT_MS = 5000
const CHANNELS_WAIT_MS = 10_000

/** Whether the join that started as `me` (generation `gen`) was replaced, ended, or its account signed out or changed. */
type Superseded = () => boolean

async function prepareAudioPipeline(cx: Cx, superseded: Superseded): Promise<MediaStream | null | false> {
  const stream = await captureMicrophone(cx)
  if (superseded()) {
    stopStreams(stream)
    return false
  }
  const sendStream = stream ? await setupMicPipeline(cx, stream) : null
  if (superseded()) {
    stopStreams(sendStream, stream)
    return false
  }
  return sendStream
}

/**
 * auto: a rejoin the user did not ask for (after a reload), never asks to take
 * the call over. takeover: the user already agreed to move the call here.
 */
// This page's id for the server: the same across WebSocket reconnects, so it
// can tell a takeover's victim resuming from the page that took over.
let tabIdValue: string | null = null
export function tabId(): string {
  // randomUUID only exists in secure contexts; a trusted-LAN http:// install lacks it.
  tabIdValue ??= globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36)
  return tabIdValue
}

export interface JoinOptions { auto?: boolean, takeover?: boolean }

export async function joinVoiceChannel(cx: Cx, channelId: string, opts: JoinOptions = {}): Promise<void> {
  if (!canJoinVoiceChannel(cx, channelId)) return
  // Every wait below can outlast a sign-out, an account switch, a leave or a
  // newer join: after each, the join goes on only if none of them happened.
  const me = myUserId()
  const attempt = ++cx.st.joinAttempt
  const ended = () => attempt !== cx.st.joinAttempt || myUserId() !== me || !usePermissionsStore().canIn(channelId, 'connect')
  let takeover = !!opts.takeover
  const ask = opts.auto || takeover ? null : askTakeover(cx)
  if (ask) {
    if (!await ask || ended()) return
    takeover = true
  }
  if (isLobby(cx, channelId)) {
    registerSignalingHandlers(cx)
    return joinViaLobby(cx, channelId, talkId => joinVoiceChannel(cx, talkId, { takeover }))
  }
  // A lobby join still waiting for its Talk must not pull the member away from this one later.
  cancelPendingLobby(cx)
  const refusal = sealingRefusal()
  if (refusal && (await refusal || ended())) return
  const { st } = cx
  st.joinSent = false
  resetMediaAnnouncements()
  closeMediaRoom()
  stopMicTest(cx)
  cleanupVoiceAudio(cx)
  registerSignalingHandlers(cx)

  const gen = ++st.joinGeneration
  st.dtx = null
  // Until the join is sent, a reconnect must not resume this call: the join
  // that follows would be a second one (see socketGap.ts).
  st.joinPendingGen = gen
  try {
    // Once it is sent, only the end of this call counts: another join that comes to nothing must not take the microphone that is still on its way.
    await runJoin(cx, channelId, gen, takeover, () => gen !== st.joinGeneration || (!st.joinSent && ended()))
  } finally {
    if (st.joinPendingGen === gen) st.joinPendingGen = null
  }
}

async function runJoin(cx: Cx, channelId: string, gen: number, takeover: boolean, superseded: Superseded) {
  const { voice, chat, st } = cx
  voice.setChannel(channelId)
  startMediaCall(cx, channelId)
  voiceSession.track(channelId, () => ({ user: myUserId(), muted: voice.isMuted, deafened: voice.isDeafened }))
  await loadIceServersWithin()
  if (superseded()) return

  const capture = prepareAudioPipeline(cx, superseded)
  const ready = await within(capture, MIC_WAIT_MS, 'late' as const)
  if (ready === false) return
  if (ready === 'late') void attachLateMicrophone(cx, capture)
  const sendStream = ready === 'late' ? null : ready

  // A join sent before the realtime socket is up would be dropped and the call
  // would wait for an answer forever (a Talk picked right after the page
  // loaded): it waits for the socket instead.
  if (!chat.isConnected) await socketUp(cx)
  if (superseded()) {
    // A capture that was not routed through the pipeline is stopped by nobody else.
    stopStreams(sendStream)
    return
  }

  // A microphone that came late is there already (attachLateMicrophone).
  if (sendStream) {
    // Closed for a muted member, or with push to talk, before anything can send it, not only with the first tick of the speaking detection.
    setMicTrackEnabled(sendStream.getAudioTracks()[0], micWanted(voice), voice)
    st.localAudioStream.value = sendStream
    voice.localAudioStream = sendStream
  }
  setupPeerConnection(cx)
  st.joinPendingGen = null
  st.joinSent = true
  st.leaveUnsent = null
  // busy_reason: this client can say "try again in a moment" when the server throttles the join (older servers ignore it).
  chat.sendWSEvent('voice_join', takeover ? { channel_id: channelId, takeover: true, tab: tabId(), busy_reason: true } : { channel_id: channelId, tab: tabId(), busy_reason: true })
  openMediaRoom()
  attachSubscriptions(cx)

  if (sendStream) {
    startSpeakingDetection(cx)
    st.pushToTalk.attach(voice)
  }
}

// Everyone sees whether I am muted or deafened (marks on my avatar), or not heard because the page is not in front.
export function sendMuteState(cx: Cx) {
  const { voice, chat, st } = cx
  if (!voice.currentChannelId) return
  chat.sendWSEvent('voice_mute_state', { muted: !!voice.isMuted || st.awayMic.marked.value, deafened: !!voice.isDeafened })
}

// How long the room state after a rejoin gets to arrive.
const ROOM_STATE_GRACE_MS = 5000

// After the WebSocket reconnected the server may have dropped our media
// peer; start a fresh connection and announce the join again. The server
// treats it as a resume (no leave/join for the others) within its grace time.
export function rejoinAfterReconnect(cx: Cx) {
  const { voice, chat, st } = cx
  const channelId = voice.currentChannelId
  // A join that is not sent yet sends itself; a resume would be a second join.
  if (st.joinPendingGen === st.joinGeneration) return
  if (!channelId) {
    if (st.leaveUnsent) {
      chat.sendWSEvent('voice_leave', { channel_id: st.leaveUnsent, tab: tabId() })
      st.leaveUnsent = null
    }
    return
  }
  // The TURN credential minted at the join may have expired by now (a call
  // can outlive it): a stale config is refetched before the new connection uses it.
  if (!iceServersExpired()) { resumeCall(cx, channelId); return }
  // A stalled request must not keep the call from resuming: after the limit
  // it resumes with the config it has, and a late answer only updates the cache.
  const gen = st.joinGeneration
  void loadIceServersWithin().then(() => {
    if (gen === st.joinGeneration && voice.currentChannelId === channelId) resumeCall(cx, channelId)
  })
}

function resumeCall(cx: Cx, channelId: string) {
  const { voice, chat } = cx
  // The server keeps the roster across a short disconnect, so nobody else
  // joins or leaves and a handshake that was dropped is not sent again.
  setupPeerConnection(cx)
  // resume: the server refuses it when another device took the call over meanwhile.
  chat.sendWSEvent('voice_join', { channel_id: channelId, resume: true, tab: tabId() })
  // After the join, so a package it produces is not dropped by the hub.
  mediaCall().resume()
  attachSubscriptions(cx)
  // The room state arrives right after the join; a share missing by then ended.
  setTimeout(() => { if (voice.currentChannelId === channelId) voice.dropEndedWatches() }, ROOM_STATE_GRACE_MS)
}

// Which video I receive is decided on the server: tell it my camera opt-outs
// and screen opt-ins after every join, and forward later changes.
function attachSubscriptions(cx: Cx) {
  const { voice, chat } = cx
  voice.setSubscriptionSink((msg: SubscribeRequest) => chat.sendWSEvent('webrtc_subscribe', msg))
  voice.resendSubscriptions()
  // The server forgot which cameras were off: ask again for what is not on screen.
  voice.resetCameraVisibility()
  sendMuteState(cx)
}

// Ends the call locally. The stored session is cleared and the channel
// unset, so neither a reload nor a reconnect rejoins it.
function endCall(cx: Cx, { notifyServer }: { notifyServer: boolean }) {
  const { voice, chat, st } = cx
  st.joinGeneration++
  st.joinAttempt++
  st.dtx = null
  resetMediaAnnouncements()
  closeMediaRoom()
  mediaCall().stop()
  voiceSession.forget()
  cleanupPeerConnection(cx)
  cleanupVoiceAudio(cx)
  stopScreenShare(cx)
  stopCamera(cx)
  if (notifyServer) {
    if (chat.isConnected) {
      if (st.joinSent && voice.currentChannelId) {
        chat.sendWSEvent('voice_leave', { channel_id: voice.currentChannelId, tab: tabId() })
      } else {
        chat.sendWSEvent('voice_leave', {})
      }
    } else if (st.joinSent && voice.currentChannelId) {
      st.leaveUnsent = voice.currentChannelId
    }
    // Not when the server ended it (taken over): another device of mine is
    // still listed in that Talk.
    forgetOwnSeat(cx)
  }
  st.joinSent = false
  voice.disconnect()
  voice.audioBlocked = false
}

// The roster keeps me until the server's voice_leave arrives; a join in that
// window must not take my own just-ended seat for another device.
function forgetOwnSeat({ voice }: Cx) {
  const me = myUserId()
  const room = voice.currentChannelId
  if (!me || !room || !voice.channelUsers[room]) return
  const others = Object.fromEntries(Object.entries(voice.channelUsers[room]).filter(([id]) => id !== me))
  voice.channelUsers = { ...voice.channelUsers, [room]: others }
}

export function leaveVoiceChannel(cx: Cx) {
  cancelPendingLobby(cx)
  endCall(cx, { notifyServer: true })
}

const KICK_NOTICE: Record<string, string> = {
  room_full: 'voice.roomFull',
  missing_permission: 'voice.noPermission',
  connection_lost: 'voice.connectionLost',
  media_unavailable: 'voice.mediaUnavailable',
  joined_elsewhere: 'voice.joinedElsewhere',
  voice_busy: 'voice.busy',
}

// Reasons this version knows and that are told by the general text of a removal.
const GENERAL_KICK = new Set(['rules_not_accepted', 'talk_rate_limited', 'talk_unavailable'])

// An admin removed me, or the server refused a full room. The server has
// already ended or rejected membership, so no voice_leave goes out.
function handleKicked(cx: Cx, payload: ServerEventPayloads['voice_kicked']) {
  const { voice } = cx
  if (lobbyRefused(cx, payload)) return
  if (!voice.currentChannelId) return
  if (payload.channel_id !== voice.currentChannelId) return
  // The browser already explained a failed media connection; the server's
  // notice for the same loss would only repeat it.
  const lost = payload.reason === 'connection_lost'
  const explained = lost && mediaConnectionAnnounced()
  if (lost) forgetOwnSeat(cx)
  endCall(cx, { notifyServer: false })
  if ((lost && callLostAway(cx, payload.channel_id)) || explained) return
  if (payload.reason === 'voice_taken_over') {
    announceTakenOver(payload.channel_id, id => { void joinVoiceChannel(cx, id, { takeover: true }) })
    return
  }
  // A reason of a newer server is a refusal too: said in general words, never dropped.
  const known = payload.reason === undefined || payload.reason in KICK_NOTICE || GENERAL_KICK.has(payload.reason)
  useToastStore().info(t(KICK_NOTICE[payload.reason ?? ''] ?? (known ? 'voice.kicked' : 'voice.refused')))
}

// Rejoins the call this very tab was in when it went away less than 30 s ago (never the call of another tab, or of
// another account). The voice store has taken the mute and deafen of that call over as it was created (stores/voice/state.ts).
// Must run once the WebSocket is connected (voice_join goes over it).
export async function resumeVoiceSession(cx: Cx) {
  const { voice, chat } = cx
  const note = voiceSession.recent()
  if (!note || voice.currentChannelId) return false
  if (note.user !== myUserId()) {
    voiceSession.forget()
    return false
  }
  const { channelId } = note
  // The list may have failed or stalled as the page started: it is asked for once more before the Talk counts as gone.
  if (!chat.isVoiceChannel(channelId)) await within(chat.fetchChannels(), CHANNELS_WAIT_MS, undefined)
  if (voice.currentChannelId) return false
  if (!chat.isVoiceChannel(channelId)) {
    voiceSession.forget()
    return false
  }
  await joinVoiceChannel(cx, channelId, { auto: true })
  return true
}

// Called from a user click when autoplay was blocked after a reload.
export function resumeRemoteAudio(cx: Cx) {
  const { voice } = cx
  voice.audioBlocked = false
  resumeRemotePlayback(voice)
}

