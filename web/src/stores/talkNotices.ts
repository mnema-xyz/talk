import { defineStore } from 'pinia'
import { computed, ref, watch, type Ref } from 'vue'
import { api } from '../shared/lib/api'
import { readItem, writeItem } from '../shared/lib/voicePlayback'
import { decodeTalknoticeSettings } from '../types/rest'
import type { Channel } from '../types/domain'
import { useAuthStore } from './auth'
import { useChatStore } from './chat'
import { holdBellOffer, mayOfferBell, OFFER_DECLINED_MS, OFFER_SHOWN_MS } from './talkNoticeMemory'
import { useServerFeaturesStore } from './serverFeatures'

const DEFAULT_QUIET_FROM = 23 * 60
const DEFAULT_QUIET_TO = 9 * 60
const JOIN_SEEN_PREFIX = 'mnema_talk_notice_join_seen:'

/** Formats minutes after midnight (0..1439) as HH:MM. */
export function formatQuietTime(minutes: number): string {
  const clamped = ((Math.trunc(minutes) % 1440) + 1440) % 1440
  const h = String(Math.floor(clamped / 60)).padStart(2, '0')
  const m = String(clamped % 60).padStart(2, '0')
  return `${h}:${m}`
}

/** Parses an HH:MM (or H:MM) input into minutes after midnight, or null when invalid. */
export function parseQuietTime(raw: string): number | null {
  const match = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(raw)
  if (!match) return null
  const h = Number(match[1])
  const m = Number(match[2])
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null
  return h * 60 + m
}

/** Returns this browser's IANA time zone, falling back to UTC. */
export function browserTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (zone && zone.length <= 64) return zone
  } catch { /* fall back to UTC */ }
  return 'UTC'
}

const joinSeenKey = (userId: string) => `${JOIN_SEEN_PREFIX}${userId}`

/** True for a signed-in non-guest, non-bot member. */
export function isRegularMember(user: object | null | undefined): boolean {
  if (!user) return false
  const flags = user as { is_guest?: boolean; is_bot?: boolean }
  return !flags.is_guest && !flags.is_bot
}

interface NoticeState {
  loaded: Ref<boolean>
  loading: Ref<boolean>
  mayBeNamed: Ref<boolean>
  quietFrom: Ref<number>
  quietTo: Ref<number>
  bells: Ref<string[]>
  panelOpenFor: Ref<string | null>
  offerChannelId: Ref<string | null>
  joinAckedFor: Ref<string | null>
  inflight: Promise<boolean> | null
  // Bumped by reset(): what was asked for before must not fill the next account's store.
  generation: number
  // Bumped by every saved change: settings asked for before it may be older than it.
  saved: number
}

function createState(): NoticeState {
  return {
    loaded: ref(false),
    loading: ref(false),
    mayBeNamed: ref(true),
    quietFrom: ref(DEFAULT_QUIET_FROM),
    quietTo: ref(DEFAULT_QUIET_TO),
    bells: ref<string[]>([]),
    panelOpenFor: ref<string | null>(null),
    offerChannelId: ref<string | null>(null),
    joinAckedFor: ref<string | null>(null),
    inflight: null,
    generation: 0,
    saved: 0,
  }
}

function resetState(s: NoticeState) {
  s.loaded.value = false
  s.loading.value = false
  s.mayBeNamed.value = true
  s.quietFrom.value = DEFAULT_QUIET_FROM
  s.quietTo.value = DEFAULT_QUIET_TO
  s.bells.value = []
  s.panelOpenFor.value = null
  s.offerChannelId.value = null
  s.joinAckedFor.value = null
  s.inflight = null
  ++s.generation
}

/** Sends a change and takes it over, unless the account changed while it was under way. */
async function save(s: NoticeState, path: string, init: Parameters<typeof api>[1], apply: () => void) {
  const mine = s.generation
  await api(path, init)
  if (mine !== s.generation) return
  ++s.saved
  apply()
}

/** Reads the settings into the store; false when the account changed meanwhile. */
async function fetchSettings(s: NoticeState): Promise<boolean> {
  const mine = s.generation
  const before = s.saved
  const data = await api('/api/me/talk-notices', { decode: decodeTalknoticeSettings })
  if (mine !== s.generation) return false
  // A change was saved while this answer was under way: ask again.
  if (before !== s.saved) return fetchSettings(s)
  s.mayBeNamed.value = data.may_be_named
  s.quietFrom.value = data.quiet_from
  s.quietTo.value = data.quiet_to
  s.bells.value = [...data.bells]
  s.loaded.value = true
  return true
}

function createNoticeActions(s: NoticeState, eligible: Ref<boolean>) {
  async function load(force = false): Promise<boolean> {
    if (!eligible.value) return false
    if (s.loaded.value && !force) return true
    if (s.inflight) return s.inflight
    s.loading.value = true
    const run: Promise<boolean> = fetchSettings(s).finally(() => {
      if (s.inflight !== run) return
      s.loading.value = false
      s.inflight = null
    })
    s.inflight = run
    return run
  }

  async function setBell(channelId: string, on: boolean): Promise<void> {
    if (!eligible.value) return
    const path = `/api/channels/${channelId}/talk-notice`
    if (on) {
      await save(s, path, { method: 'PUT', json: { time_zone: browserTimeZone() } }, () => {
        if (!s.bells.value.includes(channelId)) s.bells.value = [...s.bells.value, channelId]
        if (s.offerChannelId.value === channelId) s.offerChannelId.value = null
      })
      return
    }
    await save(s, path, { method: 'DELETE' }, () => { s.bells.value = s.bells.value.filter(id => id !== channelId) })
  }

  async function setMayBeNamed(on: boolean): Promise<void> {
    if (!eligible.value) return
    await save(s, '/api/me/talk-notices', { method: 'PUT', json: { may_be_named: on } }, () => { s.mayBeNamed.value = on })
  }

  async function setQuietHours(from: number, to: number): Promise<void> {
    if (!eligible.value) return
    const json = { quiet_from: from, quiet_to: to, time_zone: browserTimeZone() }
    await save(s, '/api/me/talk-notices', { method: 'PUT', json }, () => {
      s.quietFrom.value = from
      s.quietTo.value = to
    })
  }

  return { load, setBell, setMayBeNamed, setQuietHours }
}

/**
 * The member's Talk waiting notices: which Talks ring their bell, quiet hours,
 * whether others may be told when they wait, the expandable bell bar and the
 * one-time offer after leaving an empty Talk. Stays completely inert while the
 * server does not advertise `talks.notice`, and for guests and bots.
 */
export const useTalkNoticesStore = defineStore('talkNotices', () => {
  const auth = useAuthStore()
  const chat = useChatStore()
  const features = useServerFeaturesStore()
  const s = createState()

  const eligible = computed(() =>
    features.talksNotice && isRegularMember(auth.user),
  )
  const actions = createNoticeActions(s, eligible)

  const isDmCall = (channelId: string) => chat.dms.some(d => d.call?.talk_id === channelId)
  const canBellChannel = (channel: Channel | null | undefined) =>
    eligible.value && !!channel && channel.type === 'voice' && !channel.is_temp
  const isBelled = (channelId: string | null | undefined) => !!channelId && s.bells.value.includes(channelId)

  function needsJoinNotice(channel: Channel | null | undefined): boolean {
    const uid = auth.user?.id
    if (!eligible.value || !uid || !channel || channel.type !== 'voice' || isDmCall(channel.id)) return false
    return s.joinAckedFor.value !== uid && readItem(joinSeenKey(uid)) !== '1'
  }

  function acknowledgeJoinNotice() {
    const uid = auth.user?.id
    if (!uid) return
    s.joinAckedFor.value = uid
    writeItem(joinSeenKey(uid), '1')
  }

  function togglePanel(channelId: string) {
    if (!eligible.value) return
    s.panelOpenFor.value = s.panelOpenFor.value === channelId ? null : channelId
    if (s.panelOpenFor.value && !s.loaded.value) void actions.load().catch(() => {})
  }

  function openPanel(channelId: string) {
    if (!eligible.value) return
    s.panelOpenFor.value = channelId
    if (!s.loaded.value) void actions.load().catch(() => {})
  }

  const closePanel = () => { s.panelOpenFor.value = null }
  const offerFor = (channelId: string) => {
    const uid = auth.user?.id
    // Until the settings are here, the bell may be on already.
    if (eligible.value && s.loaded.value && uid && !isBelled(channelId) && mayOfferBell(uid, channelId)) s.offerChannelId.value = channelId
  }
  const dismissOffer = () => { s.offerChannelId.value = null }
  const holdOffer = (ms: number) => {
    const uid = auth.user?.id
    if (uid && s.offerChannelId.value) holdBellOffer(uid, s.offerChannelId.value, ms)
  }
  /** The offer is on screen: unanswered, it stays away for a day. */
  const offerSeen = () => holdOffer(OFFER_SHOWN_MS)
  /** "Not now". */
  const declineOffer = () => { holdOffer(OFFER_DECLINED_MS); dismissOffer() }
  const reset = () => resetState(s)

  watch(() => auth.user?.id, (next, prev) => { if (next !== prev) reset() })

  return {
    loaded: s.loaded, loading: s.loading, mayBeNamed: s.mayBeNamed,
    quietFrom: s.quietFrom, quietTo: s.quietTo, bells: s.bells,
    panelOpenFor: s.panelOpenFor, offerChannelId: s.offerChannelId,
    eligible, canBellChannel, isBelled, needsJoinNotice, acknowledgeJoinNotice,
    reset, togglePanel, openPanel, closePanel, offerFor, dismissOffer, offerSeen, declineOffer, ...actions,
  }
})
