import type { Member, User, UserUpdate } from '../../types/domain'
import { decodeUser } from '../../types/domain'
import { isChatMember } from '../../types/rest'
import { arrayDecoder } from '../../types/validation'
import { api } from '../../shared/lib/api'
import { useAuthStore } from '../auth'
import { usePermissionsStore } from '../permissions'
import { useServerFeaturesStore } from '../serverFeatures'
import { applyPresenceUpdate, activityOf } from '../../shared/lib/presence'
import type { Cx } from './state'
import { loadedLists } from './messageWindow'
import type { ProfilePreview } from './types'

const decodeMembers = arrayDecoder('members', isChatMember)

/** The activity a bot shows, or null. */
export function activityOfUser(cx: Cx, userId: string | null) {
  const { cs } = cx
  return userId ? cs.activityById.value[userId] ?? null : null
}

export function applyActivity(cx: Cx, update: { user_id: string; status?: unknown; activity?: unknown }) {
  const { cs } = cx
  const activity = update.status === 'offline' ? null : activityOf(update.activity)
  const next = { ...cs.activityById.value }
  if (activity) next[update.user_id] = activity
  else delete next[update.user_id]
  cs.activityById.value = next
}

/** Live status of a user; 'offline' when not connected. */
export function presenceOf(cx: Cx, userId: string | null) {
  const { cs } = cx
  return userId ? cs.presenceById.value[userId] || 'offline' : 'offline'
}

function confirmActiveMember(cx: Cx, id: string) {
  const { cs } = cx
  cs.disabledMembers.delete(id)
  const presence = cs.suppressedPresence.get(id)
  if (presence) cs.presenceById.value = applyPresenceUpdate(cs.presenceById.value, { user_id: id, status: presence })
  cs.suppressedPresence.delete(id)
}

export async function fetchMembers(cx: Cx) {
  const { cs } = cx
  const seq = ++cs.membersFetchSeq
  const revision = cs.memberRevision
  try {
    const data = await api('/api/members', { decode: decodeMembers })
    if (seq !== cs.membersFetchSeq) return
    cs.members.value = data.filter(member => {
      const disabledAt = cs.disabledMembers.get(member.id)
      if (disabledAt !== undefined && disabledAt > revision) return false
      // This request started after the disable event. Since the server only
      // returns active accounts, presence here confirms a later re-enable.
      confirmActiveMember(cx, member.id)
      return true
    }).map(member => {
      const latest = cs.memberProfileUpdates.get(member.id)
      return latest && latest.revision > revision ? { ...member, ...latest.user } : member
    })
    usePermissionsStore().setMemberRoles(cs.members.value)
  } catch (e) {
    console.error('Failed to fetch members:', e)
  }
}

type Totals = Partial<Pick<User, 'id' | 'voice_seconds' | 'message_count'>>

/**
 * Whether there are activity totals of this member to show. A server leaves out totals of none and totals this viewer is not shown
 * alike, so a member who hides them looks like one who has none yet. One's own are always known: missing means none. So it does on an
 * older server, which hides nobody's.
 */
export function showsTotals(user: Totals): boolean {
  if (user.voice_seconds !== undefined || user.message_count !== undefined) return true
  if (user.id !== undefined && user.id === useAuthStore().user?.id) return true
  const features = useServerFeaturesStore()
  return features.loaded && !features.activityPrivacy
}

/** A member without totals was active: these may be their first. Only the server knows, and it is asked once per member. */
function askForTotals(cx: Cx, member: Member) {
  if (cx.cs.askedTotals.has(member.id)) return
  cx.cs.askedTotals.add(member.id)
  refreshMemberStats(cx)
}

export function countMessageOf(cx: Cx, userId: string) {
  const m = cx.cs.members.value.find(x => x.id === userId)
  if (!m) return
  // Counting on from nothing would show a wrong total, and show it for a member who hides theirs.
  if (showsTotals(m)) m.message_count = (m.message_count || 0) + 1
  else askForTotals(cx, m)
}

/** A stay in a Talk ended; the server sends the member's new talk time to those who are shown it. */
export function onUserStats(cx: Cx, update: { user_id: string; voice_seconds: number } | undefined) {
  const m = cx.cs.members.value.find(x => x.id === update?.user_id)
  if (!m || !update) return
  if (showsTotals(m)) m.voice_seconds = update.voice_seconds
  else askForTotals(cx, m)
}

export function refreshMemberStats(cx: Cx) {
  const { cs } = cx
  clearTimeout(cs.memberStatsTimer)
  cs.memberStatsTimer = setTimeout(() => fetchMembers(cx), 3000)
}

/** The community's switch for the activity totals or a member's own moved: the list and an open profile are read again. */
export function onMemberStatsChanged(cx: Cx) {
  refreshMemberStats(cx)
  const open = cx.cs.selectedUserProfile.value
  if (open) void loadProfile(cx, open.id)
}

type DisabledUpdate = Extract<UserUpdate, { disabled: boolean }>
type ProfileUpdate = Exclude<UserUpdate, { disabled: boolean }>

function applyDisabledUpdate(cx: Cx, updated: DisabledUpdate, revision: number) {
  const { cs } = cx
  if (updated.disabled) {
    cs.disabledMembers.set(updated.id, revision)
    cs.suppressedPresence.delete(updated.id)
    cs.members.value = cs.members.value.filter(member => member.id !== updated.id)
    cs.presenceById.value = applyPresenceUpdate(cs.presenceById.value, { user_id: updated.id, status: 'offline' })
  } else {
    confirmActiveMember(cx, updated.id)
    fetchMembers(cx)
  }
}

function applyProfileUpdate({ cs }: Cx, updated: ProfileUpdate, revision: number) {
  cs.memberProfileUpdates.set(updated.id, { revision, user: updated })
  const idx = cs.members.value.findIndex(member => member.id === updated.id)
  const existing = cs.members.value[idx]
  // Profiles do not establish membership. Registration uses member_joined,
  // and re-enabling uses the authoritative active-member roster above.
  if (existing) cs.members.value[idx] = { ...existing, ...updated }
}

// Disabled updates carry no author fields; full profiles always carry a name.
function renameAuthorsEverywhere(cx: Cx, updated: ProfileUpdate) {
  const copy = (target: { avatar_url?: string; display_name?: string }) => {
    target.display_name = updated.display_name
    if ('avatar_url' in updated && updated.avatar_url !== undefined) target.avatar_url = updated.avatar_url
  }
  for (const list of loadedLists(cx)) {
    for (const m of list) {
      if (m.user_id === updated.id) copy(m)
      if (m.reply_to?.user_id === updated.id) copy(m.reply_to)
    }
  }
}

export function updateUserEverywhere(cx: Cx, updated: UserUpdate) {
  const { cs, authStore, voiceStore } = cx
  if (!updated?.id) return
  const revision = ++cs.memberRevision
  if ('disabled' in updated) applyDisabledUpdate(cx, updated, revision)
  else applyProfileUpdate(cx, updated, revision)
  if (!('disabled' in updated)) renameAuthorsEverywhere(cx, updated)
  voiceStore.updateUser(updated)
  if (authStore.user?.id === updated.id) authStore.user = { ...authStore.user, ...updated }
  if (cs.selectedUserProfile.value?.id === updated.id) {
    cs.selectedUserProfile.value = { ...cs.selectedUserProfile.value, ...updated }
  }
}

type ProfileCandidate = Pick<User, 'id'> & Partial<User> & { user_id?: string }

function resolveUserId(candidate?: ProfileCandidate): string | null {
  if (!candidate) return null
  return candidate.user_id || candidate.id || null
}

function pickProfileField<T>(primary?: T | null, secondary?: T | null, fallback: T = '' as T): T {
  if (primary) return primary
  if (secondary) return secondary
  return fallback
}

function buildInitialProfile(
  userId: string,
  candidate: ProfileCandidate,
  known?: Partial<User>
): ProfilePreview {
  const username = pickProfileField(candidate.username, known?.username, '')
  const displayName = pickProfileField(candidate.display_name, known?.display_name, candidate.username || '')
  const avatarUrl = pickProfileField(candidate.avatar_url, known?.avatar_url, '')
  const role = pickProfileField(candidate.role, known?.role, 'user')
  const createdAt = candidate.created_at || known?.created_at

  const profile: ProfilePreview = {
    id: userId,
    username,
    display_name: displayName,
    avatar_url: avatarUrl,
    role
  }
  if (createdAt) profile.created_at = createdAt
  if (candidate.is_guest || known?.is_guest) profile.is_guest = true
  if (known?.voice_seconds !== undefined) profile.voice_seconds = known.voice_seconds
  if (known?.message_count !== undefined) profile.message_count = known.message_count
  return profile
}

export async function openUserProfile(cx: Cx, userOrMessage: ProfileCandidate) {
  const { cs } = cx
  const userId = resolveUserId(userOrMessage)
  if (!userId) return

  const known = cs.members.value.find(m => m.id === userId)
  cs.selectedUserProfile.value = buildInitialProfile(userId, userOrMessage, known)
  await loadProfile(cx, userId)
}

/** Reads the profile that is open; the newest read wins. */
async function loadProfile({ cs }: Cx, userId: string) {
  const community = cs.communityGeneration
  const seq = ++cs.profileFetchSeq
  try {
    const full = await api(`/api/users/${userId}`, { decode: decodeUser })
    // Closed, or another profile opened, while this one loaded.
    const open = cs.selectedUserProfile.value
    if (seq !== cs.profileFetchSeq || community !== cs.communityGeneration || open?.id !== userId) return
    const next = { ...open, ...full }
    // A total the answer leaves out is none, or not shown any more.
    if (full.voice_seconds === undefined) delete next.voice_seconds
    if (full.message_count === undefined) delete next.message_count
    cs.selectedUserProfile.value = next
  } catch (e) {
    console.warn('Failed to fetch full user profile:', e)
  }
}

/**
 * Shows a saved change on the open profile. It applies only while the profile
 * of `id` is still the open one: a slow save that finishes after another member's
 * profile was opened must not overwrite that profile. `removeKeys` are fields a
 * save cleared, which the answer leaves out and the merge must not keep.
 */
export function patchOpenProfile(cx: Cx, id: string | undefined, patch: Partial<User>, removeKeys: (keyof User)[] = []) {
  const { cs } = cx
  const open = cs.selectedUserProfile.value
  if (!open || !id || open.id !== id) return
  const next: Partial<User> = { ...open, ...patch }
  for (const key of removeKeys) delete next[key]
  cs.selectedUserProfile.value = next as typeof open
}

export function closeUserProfile(cx: Cx) {
  const { cs } = cx
  cs.selectedUserProfile.value = null
}

export function insertMention(cx: Cx, username: string) {
  const { cs } = cx
  if (username) cs.pendingMention.value = username
}

