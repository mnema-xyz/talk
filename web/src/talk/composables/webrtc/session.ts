import * as voiceSession from '../../lib/voiceSession'
import { micWanted, setMicTrackEnabled } from '../../lib/micEnable'
import { useToastStore } from '../../../stores/toast'
import { useTalkNoticesStore } from '../../../stores/talkNotices'
import { myUserId } from '../../../stores/voice/state'
import { useAuthStore } from '../../../stores/auth'
import { usePermissionsStore } from '../../../stores/permissions'
import { mediaCall } from '../../../lib/media/api'
import { t } from '../../../i18n'
import { within } from '../../../shared/lib/within'
import type { ServerEventPayloads } from '../../../types/events'
import { iceServersExpired, loadIceServersWithin } from './iceServers'
import { attachLateMicrophone, closeMicrophone, closedFromHere } from './audioSettings'
import { cancelPendingLobby, isLobby, joinViaLobby, lobbyMoved, lobbyRefused } from './lobby'
import { resumeRemoteAudio as resumeRemotePlayback } from './remoteAudio'
import { mediaConnectionAnnounced, resetMediaAnnouncements } from './mediaRoom'
import type { Cx } from './state'
import { announceTakenOver, askTakeover } from './takeover'
import { stopCamera } from './camera'
import { MIC_WAIT_MS, prepareAudioPipeline, stopStreams, type Superseded } from './joinMicrophone'
import { expectHandover, handoverLeft } from './micHandover'
import { stopMicTest } from './micTest'
import { sealingRefusal } from './sealing'
import { cleanupPeerConnection, handleRemoteCandidate, handleRemoteOffer, setupPeerConnection } from './peer'
import { stopScreenShare } from './screen'
import { enterMediaGroup, goOnWithConnection, sendJoin, sendResume, tabId } from './joinMessage'
import { allowReturn, serverHeard, type Heard } from './returnCall'
import { cleanupVoiceAudio, startSpeakingDetection } from './voiceAudio'

// The server closed the socket because the media connection has to be a new one (4002), or for a newer tab (4001).
const MEDIA_ENDED: ReadonlySet<number> = new Set([4001, 4002])

function registerSignalingHandlers(cx: Cx) {
  const { voice, chat, st } = cx
  chat.setWebRTCHandlers({
    onOffer: offer => handleRemoteOffer(cx, offer),
    onCandidate: candidate => handleRemoteCandidate(cx, candidate),
    onKept: () => goOnWithConnection(cx),
    onKicked: payload => handleKicked(cx, payload),
    onTalkMoved: payload => lobbyMoved(cx, payload),
    onMediaGroup(type, { channel_id, n, body }) {
      if (channel_id === voice.currentChannelId) mediaCall().receive(type, n, body)
    },
    onAnswered: sentAt => mediaCall().answered(sentAt),
    onDropped(code) {
      mediaCall().lost()
      st.mediaEnded ||= code !== undefined && MEDIA_ENDED.has(code)
    }
  })
}

function canJoinVoiceChannel(cx: Cx, channelId: string): boolean {
  if (!usePermissionsStore().canIn(channelId, 'connect')) {
    useToastStore().error(t('talk.noConnect'))
    return false
  }
  return !(channelId === cx.voice.currentChannelId && cx.st.localAudioStream.value)
}

const CHANNELS_WAIT_MS = 10_000

/**
 * auto: a rejoin the user did not ask for (after a reload), never asks to take
 * the call over. takeover: the user already agreed to move the call here.
 * microphone: see prepareAudioPipeline.
 */
export interface JoinOptions { auto?: boolean, takeover?: boolean, microphone?: MediaStream | null }

export async function joinVoiceChannel(cx: Cx, channelId: string, opts: JoinOptions = {}): Promise<void> {
  const handed: Handed = { microphone: opts.microphone, taken: false }
  try {
    await tryJoin(cx, channelId, opts, handed)
  } finally {
    // The join came to nothing before it took the microphone: nobody else would close it.
    if (!handed.taken) stopStreams(handed.microphone)
  }
}

/** A microphone the page gave to the join; once it is taken, the join closes it itself. */
interface Handed { readonly microphone: MediaStream | null | undefined, taken: boolean }

async function tryJoin(cx: Cx, channelId: string, opts: JoinOptions, handed: Handed): Promise<void> {
  if (!canJoinVoiceChannel(cx, channelId)) return
  // Every wait below can outlast a sign-out, an account switch, a leave or a
  // newer join: after each, the join goes on only if none of them happened.
  const me = myUserId()
  const micClosed = closedFromHere(cx)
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
  const { voice, st } = cx
  st.joinSent = false
  resetMediaAnnouncements()
  voice.restoreMute() // an unprotected Talk before this one muted them, not they themselves
  stopMicTest(cx)
  cleanupVoiceAudio(cx)
  registerSignalingHandlers(cx)

  const gen = ++st.joinGeneration
  st.dtx = null
  st.renewals = { count: 0, at: 0 }
  // Until the join is sent, a reconnect must not resume this call: the join
  // that follows would be a second one (see socketGap.ts).
  st.joinPendingGen = gen
  try {
    // Once it is sent, only the end of this call counts: another join that comes to nothing must not take the microphone that is still on its way.
    await runJoin(cx, channelId, { takeover, handed, micClosed }, () => gen !== st.joinGeneration || (!st.joinSent && ended()))
  } finally {
    if (st.joinPendingGen === gen) st.joinPendingGen = null
  }
}

interface JoinRun { takeover: boolean, handed: Handed, micClosed: () => boolean }

async function runJoin(cx: Cx, channelId: string, { takeover, handed, micClosed }: JoinRun, superseded: Superseded) {
  const { voice, st } = cx
  voice.setChannel(channelId)
  mediaCall().start(channelId, useAuthStore().user?.id ?? '')
  expectHandover(st, voiceSession.track(channelId, () => ({ user: myUserId(), muted: voice.isMuted && !voice.mutedByCall, deafened: voice.isDeafened })))
  await loadIceServersWithin()
  if (superseded()) return

  handed.taken = true
  // A microphone that is still with the page before this one holds nothing up: the join goes in at once, and it follows.
  const handover = handoverLeft(st) > 0
  const capture = prepareAudioPipeline(cx, superseded, micClosed, handed.microphone)
  const ready = handover ? 'late' as const : await within(capture, MIC_WAIT_MS, 'late' as const)
  if (ready === false) return
  if (ready === 'late') void attachLateMicrophone(cx, capture, handover ? MIC_WAIT_MS : 0)
  const sendStream = ready === 'late' ? null : ready

  const group = await enterMediaGroup(cx, superseded, began => settledReturn(cx, channelId, began, true))
  if (superseded()) {
    // A capture that was not routed through the pipeline is stopped by nobody else.
    stopStreams(sendStream)
    return
  }
  if (!group) {
    stopStreams(sendStream)
    return cannotTakePart(cx)
  }

  // A microphone that came late is there already (attachLateMicrophone). One that was closed during the waits stays off.
  const mic = micClosed() ? null : sendStream
  if (!mic) stopStreams(sendStream)
  if (mic) {
    // Closed for a muted member, or with push to talk, before anything can send it, not only with the first tick of the speaking detection.
    setMicTrackEnabled(mic.getAudioTracks()[0], micWanted(voice), voice)
    st.localAudioStream.value = mic
    voice.localAudioStream = mic
  }
  setupPeerConnection(cx)
  st.joinPendingGen = null
  st.joinSent = true
  st.leaveUnsent = null
  sendJoin(cx, channelId, group, takeover ? { takeover: true } : {})

  if (mic) {
    startSpeakingDetection(cx)
    st.pushToTalk.attach(voice)
  }
}

/** Puts a microphone the page asked for onto the running call, or takes the one it has away (null): it goes on listening. */
export async function changeMicrophone(cx: Cx, microphone: MediaStream | null): Promise<void> {
  const { voice, st } = cx
  if (!microphone) return closeMicrophone(cx) // first: a join that is not in the Talk yet must hear of it as well
  if (!voice.currentChannelId) return stopStreams(microphone)
  const gen = st.joinGeneration
  await attachLateMicrophone(cx, prepareAudioPipeline(cx, () => gen !== st.joinGeneration, closedFromHere(cx), microphone))
}

// After the WebSocket reconnected the server holds my seat for its grace time: a join within it goes on with the call,
// and the others see nobody leave.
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
  void resumeCall(cx, channelId)
}

async function resumeCall(cx: Cx, channelId: string) {
  const { voice, chat, st } = cx
  const gen = st.joinGeneration, connection = chat.reconnectCount
  // The next reconnect resumes by itself.
  const superseded = () => gen !== st.joinGeneration || voice.currentChannelId !== channelId || !chat.isConnected || chat.reconnectCount !== connection
  // The last sign of the server, not the moment this socket opened: two gaps with no answer between them add up.
  if (!settledReturn(cx, channelId, serverHeard(), micLive(cx))) return
  // The TURN credential minted at the join may have expired by now (a call can outlive it): a stale config is refetched
  // before a new connection uses it. A stalled request must not keep the call from resuming: after the limit it goes on
  // with the config it has, and a late answer only updates the cache.
  if (iceServersExpired()) await loadIceServersWithin()
  const group = superseded() ? null : await enterMediaGroup(cx, superseded, () => settledReturn(cx, channelId, serverHeard(), micLive(cx)))
  if (superseded()) return
  if (!group) return cannotTakePart(cx)
  sendResume(cx, channelId, group)
  // The room state arrives right after the join; a share missing by then ended.
  voice.settleWatches()
}

/** A microphone that is open, or still on its way: it would open by itself when it arrives. */
function micLive(cx: Cx): boolean {
  return !!cx.st.localAudioStream.value || cx.st.micAwaited.value !== null
}

/** False when the gap is too long: the call has been ended and a notice with Join stays. Camera and screen share only survive a short gap. */
function settledReturn(cx: Cx, channelId: string, since: Heard, micOn: boolean): boolean {
  if (allowReturn(cx, since, micOn, () => { void joinVoiceChannel(cx, channelId) })) return true
  endCall(cx, { notifyServer: cx.st.joinSent && cx.chat.isConnected })
  return false
}

/** Without a place in the media group there is no call: the keys could not be made, or the server is another version. */
export function cannotTakePart(cx: Cx) {
  endCall(cx, { notifyServer: true })
  useToastStore().error(t('voice.mediaUnavailable'))
}

// Ends the call locally. The stored session is cleared and the channel
// unset, so neither a reload nor a reconnect rejoins it.
function endCall(cx: Cx, { notifyServer }: { notifyServer: boolean }) {
  const { voice, chat, st } = cx
  st.joinGeneration++
  st.joinAttempt++
  st.dtx = null
  resetMediaAnnouncements()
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
  talk_unavailable: 'voice.talkEnded',
}

// Reasons this version knows and that are told by the general text of a removal.
const GENERAL_KICK = new Set(['rules_not_accepted', 'talk_rate_limited'])

// An admin removed me, or the server refused a full room. The server has
// already ended or rejected membership, so no voice_leave goes out.
function handleKicked(cx: Cx, payload: ServerEventPayloads['voice_kicked']) {
  const { voice } = cx
  if (lobbyRefused(cx, payload)) return
  if (!voice.currentChannelId) return
  if (payload.channel_id !== voice.currentChannelId) return
  // The browser already explained a failed media connection; the server's
  // notice for the same loss would only repeat it.
  const explained = payload.reason === 'connection_lost' && mediaConnectionAnnounced()
  endCall(cx, { notifyServer: false })
  // The member did not leave: no "nobody else was here" for a call the server ended.
  useTalkNoticesStore().dismissOffer()
  if (explained) return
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

