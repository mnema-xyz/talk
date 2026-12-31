// WebSocket is not represented in OpenAPI. These payloads follow
// internal/ws/{handle,voice,presence,signal,lifecycle}.go and chat publications.
import type { ModerationNotice } from '../shared/lib/moderation'
import type { Message, Poll, ReactionSummary, User, UserUpdate, VoiceUser, Presence } from './domain'
import type { ChatRound, ChatUserRef, CommunityeventsCommunityEvent, CommunityeventsEventComment } from './rest'
import { withMessageDefaults } from '../shared/lib/compat/olderServers'
import { isAuthUser, isChatMessage, isChatPoll, isChatReactionSummary, isChatRound, isCommunityeventsCommunityEvent } from './rest'
import type { StageHand, StageTalkPower, TalkReaction } from './stageEvents'
import type { ServerEventShapes } from './eventShapes'
import { STAGE_EVENT_CHECKS } from './stageEvents'
import { NOTICE_EVENT_CHECKS } from './noticeEvents'
import type { Add, Claim, Enter, ServerBodies } from '../lib/media/lineMessages'
import { MEDIA_GROUP_EVENT_CHECKS, type InTalk } from './mediaGroupEvents'
import type { DirectMessageMember, DirectMessageRef, DmCallEnd, DmCallRing } from './dmEvents'
import { DM_EVENT_CHECKS } from './dmEvents'
import type { InteractionDeferred, InteractionModal, InteractionResponse } from './botEvents'
import { BOT_EVENT_CHECKS } from './botEvents'
import type { ReadStateUpdate } from './readStateEvents'
import { isReadStateUpdate } from './readStateEvents'
import { ContractError, onlyFields, hasOwn, isRecord, isIdentifier, isTimestamp, isInteger, isString, isArrayOf, isDictionaryOf } from './validation'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue | undefined }
export interface MediaState { channel_id: string; user_id: string; screen: boolean; camera: boolean }
export interface ScreenViewers { channel_id: string; user_id: string; viewers: string[] }
/** One encoding of a screen share as its sender declares it. */
export interface ScreenLayer { width: number; height: number; fps: number }
export interface ScreenLayers { channel_id: string; user_id: string; layers: ScreenLayer[] }
/** The layer of a screen share this connection receives (-1 before the first picture) and whether the server chose it. */
export interface ScreenReception { channel_id: string; user_id: string; layer: number; auto: boolean }
/** The layers of my own screen share (or, with source 'camera', of my camera) that someone receives. */
export interface ScreenLayersWanted { channel_id: string; layers: number[]; source?: 'camera' }
/** Whose cameras the server does not forward to me (it caps them per viewer); [] for none. */
export interface CamerasCapped { channel_id: string; user_ids: string[] }
export interface SpeakingState { channel_id: string; user_id: string; active: boolean }
export interface MuteState { channel_id: string; user_id: string; muted: boolean; deafened: boolean }
export interface VoiceRooms { started: Record<string, string>; now: string }
export type VoiceSnapshot = Record<string, Record<string, VoiceUser>>

export type {  InteractionModal, InteractionResponse }
export type VoiceStateUpdate =
  | { action: 'join'; channel_id: string; user: VoiceUser; started_at: string }
  | { action: 'leave'; channel_id: string; user_id: string }

/** A bot's reply to a slash command that only the member who ran it sees (never stored). */
/** What a bot says it is doing: Discord's activity type (0 playing, 2 listening, 3 watching, 4 custom, 5 competing) and a short text. */
interface BotActivity {
  type: number
  name: string
}

function isBotActivity(value: unknown): value is BotActivity {
  return isRecord(value) && isInteger(value['type']) && value['type'] >= 0 && value['type'] <= 5
    && isString(value['name'], 128) && value['name'] !== ''
}

export interface ServerEventPayloads {
  pong: { t: number }
  server_info: { version: string; screen_layers?: number; camera_layers?: number }
  system_update: { version: string }
  presence_snapshot: Record<string, Presence> | string[]
  /** A bot that set an activity (PRESENCE_UPDATE of the bot gateway) also sends it. */
  presence_update: { user_id: string; status: Presence; activity?: BotActivity }
  member_joined: User
  channels_changed: null
  /** Roles, assignments or overwrites changed for this user: refetch GET /api/permissions and /api/channels. */
  permissions_changed: null
  /** A role was created, edited, deleted, reordered or assigned: refetch GET /api/roles and /api/members. */
  roles_changed: null
  /** Other activity totals are shown than before (the community's switch or a member's own moved): refetch GET /api/members and an open profile. */
  member_stats_changed: null
  /** The server told the caller something, or they read it (own sessions only): refetch GET /api/me/system-notices. */
  system_notices_changed: null
  /** A custom emoji was added, renamed or deleted: refetch GET /api/emoji. */
  emoji_changed: null
  /** The caller followed or unfollowed a thread (sent to their own sessions only). */
  thread_follow_updated: { thread_id: string; channel_id: string; following: boolean }
  /** The caller blocked or unblocked a member (own sessions only): refetch GET /api/me/blocks. */
  block_updated: { user_id: string; blocked: boolean }
  /** The caller saved or removed a message (own sessions only): refetch GET /api/me/saved. */
  saved_updated: { message_id: string; saved: boolean }
  /** The caller's reminder was made, fell due or was removed (own sessions only): refetch GET /api/me/reminders. */
  reminder_update: { id: string; state: 'created' | 'due' | 'removed' }
  /** The caller's scheduled message was made, changed, sent or refused (own sessions only): refetch GET /api/me/scheduled. */
  scheduled_message_update: { id: string; channel_id: string; state: 'created' | 'updated' | 'sent' | 'failed' | 'deleted'; reason?: string }
  /** A direct message was started with the receiver, or the receiver was added to a group: a DirectMessage as GET /api/dms/{id} returns it. */
  dm_created: DirectMessageRef
  /** A member joined a group direct message the receiver is in. */
  dm_member_added: { dm_id: string; member: DirectMessageMember }
  /** A member left a group direct message the receiver is in (or the receiver left it on another device). */
  dm_member_removed: { dm_id: string; member: DirectMessageMember }
  /** The caller closed, reopened or favourited a conversation (own sessions only): read it again; dm_id null: the whole list (their settings changed). */
  dm_prefs_updated: { dm_id: string | null }
  /** A Talk was started from, or shared into, a conversation: everyone but the caller has an incoming call (dm_call_end stops it). */
  dm_call_ring: DmCallRing
  /** The call stopped ringing (answered, cancelled, timeout) or is over (ended); `active`: somebody is still in the Talk. */
  dm_call_end: DmCallEnd
  typing: { channel_id: string; user_id: string }
  read_state: ReadStateUpdate
  message_create: Message
  message_update: Message
  message_delete: { id: string; channel_id: string; parent_id: string | null }
  message_reaction: { message_id: string; channel_id?: string; reactions: ReactionSummary[] }
  /** Tallies of a poll after a vote or its end; the same for every viewer (no voters in an anonymous poll). */
  poll_update: { message_id: string; channel_id: string; poll: Poll }
  /** What became of the text of a voice message (the server's messages.voice_text): done with text, none for ever, later: ask again. */
  voice_text: { channel_id: string; message_id: string; media_id: string; state: 'done' | 'none' | 'later'; text?: string }
  /** A "Who's in?" after an answer, a word of whoever asked, or its end; the same for every viewer. */
  round_update: { message_id: string; channel_id: string; round: ChatRound }
  /** A message was pinned or unpinned: refetch GET /api/channels/{id}/pins and note it in the channel. */
  pins_changed: { channel_id: string; message_id: string; pinned: boolean; actor_id: string; actor_name: string; pinned_at?: string; pinned_by?: ChatUserRef }
  interaction_response: InteractionResponse
  interaction_modal: InteractionModal
  interaction_deferred: InteractionDeferred
  user_update: UserUpdate
  /** A member's timeout started (timeout_until) or ended (null). */
  member_timeout: { id: string; timeout_until: string | null }
  /** A member took or dropped a role they may choose themselves: their roles now. */
  member_roles_changed: { id: string; role_ids: string[] }
  /** Told to the member a moderator acted on. */
  moderation_notice: ModerationNotice
  /** A moderator signed this member out everywhere (/kick); the connection closes right after. They may sign in again at once. */
  kicked: { reason: string }
  webrtc_offer: { type: 'offer'; sdp: string }
  webrtc_candidate: RTCIceCandidateInit
  webrtc_kept: { channel_id: string }
  voice_snapshot: VoiceSnapshot
  voice_state_update: VoiceStateUpdate
  voice_rooms: VoiceRooms
  user_stats: { user_id: string; voice_seconds: number }
  webrtc_media_state: MediaState
  screen_viewers: ScreenViewers
  screen_layers: ScreenLayers
  screen_quality: ScreenReception
  screen_layers_wanted: ScreenLayersWanted
  cameras_capped: CamerasCapped
  voice_speaking: SpeakingState
  voice_mute_state: MuteState
  voice_kicked: { channel_id: string; reason?: 'room_full' | 'missing_permission' | 'rules_not_accepted' | 'talk_rate_limited' | 'talk_unavailable' | 'connection_lost' | 'media_unavailable' | 'joined_elsewhere' | 'voice_taken_over' | 'voice_busy' | (string & {}) }
  /** Who leads a temporary Talk now (null: nobody). */
  talk_leader: { channel_id: string; leader_id: string | null }
  /** Joining a Create-a-Talk lobby opened this Talk: join it like any other. */
  talk_moved: { from_channel_id: string; channel_id: string }
  media_room: InTalk<ServerBodies['media_room']>
  media_refused: InTalk<ServerBodies['media_refused']>
  media_seat: InTalk<ServerBodies['media_seat']>
  media_lead: InTalk<ServerBodies['media_lead']>
  media_commit: InTalk<ServerBodies['media_commit']>
  media_proposal: InTalk<ServerBodies['media_proposal']>
  media_beat: InTalk<ServerBodies['media_beat']>
  media_later: InTalk<ServerBodies['media_later']>
  stage_hand: StageHand
  stage_talk_power: StageTalkPower
  talk_reaction: TalkReaction
  /** Tags in a forum channel changed. */
  forum_tags_changed: { channel_id: string }
  event_update: CommunityeventsCommunityEvent
  event_delete: { id: string }
  event_reminder: { event_id: string; title: string; start_time: string; channel_id?: string }
  /** One member's sign-up for an event role changed without their doing: they moved up from the waitlist, or a moderator removed them. */
  event_signup_notice: { event_id: string; title: string; kind: 'promoted' | 'removed' | 'waitlisted'; role_name: string; start_time: string; channel_id?: string }
  /** A comment of an event was created, edited or deleted (comment is absent when deleted). */
  event_comment: { action: 'created' | 'updated' | 'deleted'; event_id: string; comment_id: string; comment?: CommunityeventsEventComment }
  /** A new comment on an event the member created or attends and did not mute. */
  event_comment_notice: { event_id: string; title: string; author_name: string; excerpt: string; channel_id?: string }
  /** The open-report count changed; sent only to members who hold Manage reports. */
  reports_open: { open: number }
  /** Somebody wants to come in through a guest link that asks, and this member may answer; comes again with the same id while it is open. */
  guest_request: ServerEventShapes['guest_request']
  /** The question is over, or not this member's any more. */
  guest_request_done: ServerEventShapes['guest_request_done']
  /** A guest came into a text channel or a forum post through a guest link. */
  guest_arrived: ServerEventShapes['guest_arrived']
  /** An administrator paused guest links or ended the pause. */
  guest_pause: ServerEventShapes['guest_pause']
  community_updated: { community_name: string; community_icon?: string } // the Owner renamed the community or changed its icon (community_icon: the new version, '' when removed)
}

/** What only the socket of a guest is sent (GET /api/guest/ws), besides those of the members' events that are on the server's list. */
export interface GuestEventPayloads {
  guest_state: ServerEventShapes['guest_state']
  guest_message_create: ServerEventShapes['guest_message_create']
  guest_message_update: ServerEventShapes['guest_message_update']
  guest_message_delete: ServerEventShapes['guest_message_delete']
  guest_message_reaction: ServerEventShapes['guest_message_reaction']
}

type EventUnion<Payloads> = { [K in keyof Payloads]: { type: K; payload: Payloads[K] } }[keyof Payloads]
export type ServerEvent = EventUnion<ServerEventPayloads>
export type ServerEventType = keyof ServerEventPayloads

export type SubscribeRequest =
  | { kind: 'camera'; user_id: string; on: boolean; all?: false; quality?: never; fit?: never; fit_px?: number }
  | { kind: 'screen'; user_id: string; on: boolean; all?: false; quality?: 'auto' | number; fit?: number; fit_px?: never }
  | { kind: 'camera'; all: true; on: boolean; user_id?: never; quality?: never; fit?: never; fit_px?: never }
  | { kind: 'camera'; user_ids: string[]; on: boolean; user_id?: never; all?: false; quality?: never; fit?: never; fit_px?: never }

export interface ClientEventPayloads {
  ping: { t: number }
  presence_idle: { idle: boolean }
  voice_join: { channel_id: string; takeover?: true; resume?: true; tab: string; media: 2; group?: Enter; keep_media?: true }
  voice_leave: { channel_id?: string; tab?: string }
  typing: { channel_id: string }
  voice_speaking: { active: boolean }
  voice_mute_state: { muted: boolean; deafened: boolean }
  webrtc_answer: RTCSessionDescriptionInit
  webrtc_candidate: RTCIceCandidateInit
  webrtc_diag: { [key: string]: JsonValue | undefined }
  webrtc_request_keyframe: { source?: 'screen' | 'camera' }
  webrtc_subscribe: SubscribeRequest
  webrtc_layers: { layers: ScreenLayer[]; source?: 'camera' }
  webrtc_screenshare_start: Record<string, never>
  webrtc_screenshare_stop: Record<string, never>
  webrtc_camera_stop: Record<string, never>
  media_proof: { channel_id: string; body: { state: Claim } }
  media_offer: { channel_id: string; body: { package: string } }
  media_propose: { channel_id: string; body: { number: number; proposal: string } }
  media_commit: { channel_id: string; body: { base: Claim | null; next: string; commit?: string; welcome?: string; adds?: Add[]; removes?: string[]; renews?: string[] } }
  media_complain: { channel_id: string; body: { number: number } }
  media_beat: { channel_id: string; body: { heartbeat: string } }
  stage_hand: { raised: boolean; user_id?: string }
  stage_talk_power: { user_id: string; granted: boolean }
  talk_reaction: { emoji: string }
}

export function isPresence(value: unknown): value is Presence {
  return value === 'online' || value === 'away' || value === 'dnd' || value === 'focus' || value === 'offline'
}

export function isVoiceUser(value: unknown): value is VoiceUser {
  return isRecord(value) && isTimestamp(value['joined_at'])
    && typeof value['muted'] === 'boolean' && typeof value['deafened'] === 'boolean'
    && (!hasOwn(value, 'talk_power') || typeof value['talk_power'] === 'boolean')
    && (!hasOwn(value, 'hand_raised_at') || isTimestamp(value['hand_raised_at']))
    && isAuthUser(value)
}

function isOptionalString(value: unknown, maxLen: number): boolean {
  if (value === undefined || value === null) return true
  return isString(value, maxLen)
}

function isOptionalSdpMLineIndex(value: unknown): boolean {
  if (value === undefined || value === null) return true
  return isInteger(value) && value >= 0 && value <= 65_535
}

export function isIceCandidate(value: unknown): value is RTCIceCandidateInit {
  if (!isRecord(value)) return false
  if (!isString(value['candidate'], 16_384)) return false
  if (!isOptionalString(value['sdpMid'], 256)) return false
  if (!isOptionalSdpMLineIndex(value['sdpMLineIndex'])) return false
  return isOptionalString(value['usernameFragment'], 256)
}

// Variant payloads are spread into stores, so every retained field must belong
// to the validated variant. Go publishes these exact read-state/admin shapes.

/** A screen share has at most this many layers (internal/sfu MaxLayers). */
export const MAX_SCREEN_LAYERS = 3

function isLayerIndex(value: unknown): value is number {
  return isInteger(value) && value >= 0 && value < MAX_SCREEN_LAYERS
}

function isScreenLayer(value: unknown): value is ScreenLayer {
  return isRecord(value) && isInteger(value['width']) && isInteger(value['height']) && isInteger(value['fps'])
    && value['width'] > 0 && value['height'] > 0 && value['fps'] > 0
    && onlyFields(value, ['width', 'height', 'fps'])
}

function roomUser(value: Record<string, unknown>): boolean {
  return isIdentifier(value['channel_id']) && isIdentifier(value['user_id'])
}

type RecordCheck = (payload: Record<string, unknown>) => boolean

// Events whose payload is not a JSON object (null, an array or a user map).
const NON_OBJECT_CHECKS = new Map<string, (payload: unknown) => boolean>([
  ['channels_changed', payload => payload === null],
  ['permissions_changed', payload => payload === null],
  ['roles_changed', payload => payload === null],
  ['member_stats_changed', payload => payload === null],
  ['system_notices_changed', payload => payload === null],
  ['emoji_changed', payload => payload === null],
  ['member_joined', isAuthUser],
  ['message_create', isChatMessage],
  ['message_update', isChatMessage],
  ['event_update', isCommunityeventsCommunityEvent],
  ['presence_snapshot', payload => isArrayOf(payload, isIdentifier) || isDictionaryOf(payload, isPresence)],
  ['voice_snapshot', payload => isDictionaryOf(payload, (users): users is Record<string, VoiceUser> => isDictionaryOf(users, isVoiceUser))]
])

// Events whose payload is a JSON object, by event type.
const OBJECT_CHECKS = new Map<string, RecordCheck>([
  ['pong', payload => typeof payload['t'] === 'number' && Number.isFinite(payload['t'])],
  ['server_info', payload => isString(payload['version'], 64)
    && (!hasOwn(payload, 'screen_layers') || (isInteger(payload['screen_layers']) && payload['screen_layers'] >= 0 && payload['screen_layers'] <= MAX_SCREEN_LAYERS))
    && (!hasOwn(payload, 'camera_layers') || (isInteger(payload['camera_layers']) && payload['camera_layers'] >= 0 && payload['camera_layers'] <= MAX_SCREEN_LAYERS))],
  ['system_update', payload => isString(payload['version'], 64)],
  ['reports_open', payload => isInteger(payload['open']) && payload['open'] >= 0],
  ['guest_request', payload => isIdentifier(payload['id']) && isString(payload['name'], 128) && (payload['scope'] === 'talk' || payload['scope'] === 'chat' || payload['scope'] === 'post')
    && isIdentifier(payload['channel_id']) && (!hasOwn(payload, 'post_id') || isIdentifier(payload['post_id']))],
  ['guest_request_done', payload => isIdentifier(payload['id'])],
  ['guest_arrived', payload => isIdentifier(payload['channel_id'])
    && isRecord(payload['user']) && isIdentifier(payload['user']['id']) && isString(payload['user']['name'], 128) && payload['user']['name'] !== ''
    && isRecord(payload['link_owner']) && isIdentifier(payload['link_owner']['id']) && isString(payload['link_owner']['name'], 128) && payload['link_owner']['name'] !== ''
    && (!hasOwn(payload, 'post_id') || isIdentifier(payload['post_id']))
    && isTimestamp(payload['at'])],
  ['guest_pause', payload => typeof payload['active'] === 'boolean' && (!hasOwn(payload, 'until') || isTimestamp(payload['until']))],
  ['presence_update', payload => isIdentifier(payload['user_id']) && isPresence(payload['status'])
    && (!hasOwn(payload, 'activity') || isBotActivity(payload['activity']))],
  ['typing', roomUser],
  ['read_state', isReadStateUpdate],
  ['message_delete', payload => isIdentifier(payload['id']) && isIdentifier(payload['channel_id'])
    && (payload['parent_id'] === null || isIdentifier(payload['parent_id']))],
  ['thread_follow_updated', payload => isIdentifier(payload['thread_id']) && isIdentifier(payload['channel_id']) && typeof payload['following'] === 'boolean'],
  ['pins_changed', payload => isIdentifier(payload['channel_id']) && isIdentifier(payload['message_id']) && typeof payload['pinned'] === 'boolean'
    && isIdentifier(payload['actor_id']) && isString(payload['actor_name'], 128)],
  ['message_reaction', payload => isIdentifier(payload['message_id']) && (!hasOwn(payload, 'channel_id') || isIdentifier(payload['channel_id']))
    && isArrayOf(payload['reactions'], isChatReactionSummary)],
  ['poll_update', payload => isIdentifier(payload['message_id']) && isIdentifier(payload['channel_id']) && isChatPoll(payload['poll'])],
  ['voice_text', payload => isIdentifier(payload['channel_id']) && isIdentifier(payload['message_id']) && isIdentifier(payload['media_id']) && ['done', 'none', 'later'].includes(String(payload['state'])) && (!hasOwn(payload, 'text') || isString(payload['text'], 65_536))],
  ['round_update', payload => isIdentifier(payload['message_id']) && isIdentifier(payload['channel_id']) && isChatRound(payload['round'])],
  ['user_update', payload => hasOwn(payload, 'disabled')
    ? isIdentifier(payload['id']) && typeof payload['disabled'] === 'boolean' && onlyFields(payload, ['id', 'disabled'])
    : isAuthUser(payload)],
  ['member_timeout', payload => isIdentifier(payload['id']) && (payload['timeout_until'] === null || isTimestamp(payload['timeout_until']))
    && onlyFields(payload, ['id', 'timeout_until'])],
  ['member_roles_changed', payload => isIdentifier(payload['id']) && isArrayOf(payload['role_ids'], isIdentifier) && onlyFields(payload, ['id', 'role_ids'])],
  ['kicked', payload => isString(payload['reason'], 400) && onlyFields(payload, ['reason'])],
  ['reminder_update', payload => isIdentifier(payload['id']) && (payload['state'] === 'created' || payload['state'] === 'due' || payload['state'] === 'removed')
    && onlyFields(payload, ['id', 'state'])],
  ['scheduled_message_update', payload => isIdentifier(payload['id']) && isIdentifier(payload['channel_id'])
    && ['created', 'updated', 'sent', 'failed', 'deleted'].includes(String(payload['state']))
    && (!hasOwn(payload, 'reason') || isString(payload['reason'], 64)) && onlyFields(payload, ['id', 'channel_id', 'state', 'reason'])],
  ['saved_updated', payload => isIdentifier(payload['message_id']) && typeof payload['saved'] === 'boolean' && onlyFields(payload, ['message_id', 'saved'])],
  ['block_updated', payload => isIdentifier(payload['user_id']) && typeof payload['blocked'] === 'boolean' && onlyFields(payload, ['user_id', 'blocked'])],
  ['webrtc_offer', payload => payload['type'] === 'offer' && isString(payload['sdp'], 262_144)],
  ['webrtc_candidate', isIceCandidate],
  ['voice_state_update', payload => isIdentifier(payload['channel_id']) && (
    payload['action'] === 'leave' ? isIdentifier(payload['user_id'])
      : payload['action'] === 'join' && isVoiceUser(payload['user']) && isTimestamp(payload['started_at']))],
  ['voice_rooms', payload => isDictionaryOf(payload['started'], isTimestamp) && isTimestamp(payload['now'])],
  ['user_stats', payload => isIdentifier(payload['user_id']) && isInteger(payload['voice_seconds'])],
  ['webrtc_media_state', payload => roomUser(payload) && typeof payload['screen'] === 'boolean' && typeof payload['camera'] === 'boolean'],
  ['screen_viewers', payload => roomUser(payload) && isArrayOf(payload['viewers'], isIdentifier)],
  ['screen_layers', payload => roomUser(payload) && isArrayOf(payload['layers'], isScreenLayer) && (payload['layers'] as unknown[]).length <= MAX_SCREEN_LAYERS],
  ['screen_quality', payload => roomUser(payload) && isInteger(payload['layer']) && payload['layer'] >= -1 && payload['layer'] < MAX_SCREEN_LAYERS
    && typeof payload['auto'] === 'boolean'],
  ['screen_layers_wanted', payload => isIdentifier(payload['channel_id']) && isArrayOf(payload['layers'], isLayerIndex)
    && (!hasOwn(payload, 'source') || payload['source'] === 'camera')],
  ['cameras_capped', payload => isIdentifier(payload['channel_id']) && isArrayOf(payload['user_ids'], isIdentifier)],
  ['voice_speaking', payload => roomUser(payload) && typeof payload['active'] === 'boolean'],
  ['voice_mute_state', payload => roomUser(payload) && typeof payload['muted'] === 'boolean' && typeof payload['deafened'] === 'boolean'],
  ['voice_kicked', payload => isIdentifier(payload['channel_id'])
    // A reason this version does not know (a newer server) is still a refusal and is shown as one, never dropped.
    && (!hasOwn(payload, 'reason') || (isString(payload['reason'], 64) && payload['reason'] !== ''))],
  ['talk_leader', payload => isIdentifier(payload['channel_id']) && (payload['leader_id'] === null || isIdentifier(payload['leader_id']))],
  ['webrtc_kept', payload => isIdentifier(payload['channel_id'])],
  ['talk_moved', payload => isIdentifier(payload['from_channel_id']) && isIdentifier(payload['channel_id'])],
  ...STAGE_EVENT_CHECKS,
  ...DM_EVENT_CHECKS,
  ...BOT_EVENT_CHECKS,
  ...MEDIA_GROUP_EVENT_CHECKS,
  ...NOTICE_EVENT_CHECKS
])

// The check registered for an event type. The wire-controlled name is only
// compared, never used as a key or method name.
function checkFor<T>(checks: ReadonlyMap<string, T>, type: string): T | undefined {
  for (const [name, check] of checks) if (name === type) return check
  return undefined
}

export function isServerEvent(value: unknown): value is ServerEvent {
  if (!isRecord(value) || typeof value['type'] !== 'string') return false
  const payload = value['payload']
  const direct = checkFor(NON_OBJECT_CHECKS, value['type'])
  if (direct) return direct(payload)
  if (!isRecord(payload)) return false
  return checkFor(OBJECT_CHECKS, value['type'])?.(payload) ?? false
}


const SERVER_EVENT_TYPES = new Set<string>([
  'pong', 'server_info', 'system_update', 'presence_snapshot', 'presence_update', 'member_joined',
  'channels_changed', 'permissions_changed', 'roles_changed', 'member_stats_changed', 'system_notices_changed', 'emoji_changed', 'block_updated', 'saved_updated', 'reminder_update', 'scheduled_message_update', 'thread_follow_updated', 'dm_created', 'dm_member_added', 'dm_member_removed', 'dm_prefs_updated', 'dm_call_ring', 'dm_call_end', 'typing', 'read_state', 'message_create', 'message_update', 'message_delete',
  'message_reaction', 'poll_update', 'round_update', 'voice_text', 'pins_changed', 'interaction_response', 'interaction_modal', 'interaction_deferred', 'user_update', 'member_timeout', 'member_roles_changed', 'moderation_notice', 'kicked', 'webrtc_offer', 'webrtc_candidate', 'webrtc_kept', 'voice_snapshot',
  'voice_state_update', 'voice_rooms', 'user_stats', 'webrtc_media_state', 'screen_viewers',
  'screen_layers', 'screen_quality', 'screen_layers_wanted', 'cameras_capped', 'voice_speaking', 'voice_mute_state', 'voice_kicked', 'talk_leader', 'talk_moved', 'stage_hand', 'stage_talk_power', 'talk_reaction', 'media_room', 'media_refused', 'media_seat', 'media_lead', 'media_commit', 'media_proposal', 'media_beat', 'media_later', 'forum_tags_changed', 'event_update', 'event_delete', 'event_reminder', 'event_signup_notice', 'event_comment', 'event_comment_notice', 'community_updated', 'reports_open', 'guest_request', 'guest_request_done', 'guest_arrived', 'guest_pause'
])

/** Unknown event names stay ignorable for forward compatibility; malformed
 * known events never reach stores. No payload is included in the error. */
export function decodeServerEvent(value: unknown): ServerEvent | null {
  if (isRecord(value) && typeof value['type'] === 'string' && !SERVER_EVENT_TYPES.has(value['type'])) return null
  const event = withMessageDefaults(value)
  if (!isServerEvent(event)) throw new ContractError('WebSocket event') // i18n-ignore: schema name
  return event
}
