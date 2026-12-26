// What the signed-in member's page knows about guest links. A 404 on
// GET /api/me/guest-links means the server has guests switched off: the page
// then shows nothing new.
import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, type ComputedRef, type Ref } from 'vue'
import { api, isApiError } from '../shared/lib/api'
import { arrivalFrom, channelGuests, linkRequest, pauseActiveAt, pauseRequest, type ChannelGuest, type GuestWho, type LinkRequestInput } from '../shared/lib/guestDoor'
import { decodeGuestAdminOverview, decodeGuestChannelGuests, decodeGuestLink, decodeGuestLinkList, decodeGuestSettings, decodeRaidGuestPause, type GuestLink, type GuestLinkList, type GuestSettings, type GuestVisit, type RaidGuestPause } from '../types/rest'

export type GuestPause = { active: boolean; until?: string }

type DoorRefs = {
  released: Ref<boolean>
  enabled: Ref<boolean>
  who: Ref<GuestWho>
  links: Ref<GuestLink[]>
  adminLinks: Ref<GuestLink[]>
  adminVisits: Ref<GuestVisit[]>
  maxLive: Ref<number>
  speakWait: Ref<number>
  writeWait: Ref<number>
  visits: Ref<ChannelGuest[]>
  pause: Ref<GuestPause | null>
  now: Ref<number>
  adminReady: Ref<boolean>
  adminDenied: Ref<boolean>
  open: ComputedRef<boolean>
  /** Grows with every reset; an answer asked before it is dropped. */
  generation: number
  tickTimer: ReturnType<typeof setInterval> | null
  endTimer: ReturnType<typeof setTimeout> | null
}

function stopPauseTimers(door: DoorRefs) {
  if (door.tickTimer !== null) { clearInterval(door.tickTimer); door.tickTimer = null }
  if (door.endTimer !== null) { clearTimeout(door.endTimer); door.endTimer = null }
}

function applyPause(door: DoorRefs, next: RaidGuestPause | null) {
  stopPauseTimers(door)
  const now = Date.now()
  door.now.value = now
  if (!next || !pauseActiveAt(next, now)) {
    door.pause.value = null
    return
  }
  door.pause.value = next.until ? { active: true, until: next.until } : { active: true }
  if (!next.until) return
  const remaining = Date.parse(next.until) - now
  if (Number.isNaN(remaining) || remaining <= 0) {
    door.pause.value = null
    return
  }
  door.tickTimer = setInterval(() => {
    door.now.value = Date.now()
    if (!pauseActiveAt(door.pause.value, door.now.value)) applyPause(door, null)
  }, 30_000)
  door.endTimer = setTimeout(() => applyPause(door, null), Math.min(remaining + 200, 86_400_000))
}

function shut(door: DoorRefs) {
  door.released.value = false
  door.enabled.value = false
  door.links.value = []
  door.adminLinks.value = []
  door.adminVisits.value = []
  applyPause(door, null)
}

/** Sign-out or another community: nothing of the old member stays, link codes least of all. */
function reset(door: DoorRefs) {
  door.generation++
  shut(door)
  door.who.value = 'create_invites'
  door.maxLive.value = 3
  door.speakWait.value = 0
  door.writeWait.value = 0
  door.visits.value = []
  door.adminReady.value = false
  door.adminDenied.value = false
}

function applySettings(door: DoorRefs, settings: GuestSettings) {
  door.enabled.value = settings.enabled
  door.who.value = settings.who
}

function applyList(door: DoorRefs, data: GuestLinkList) {
  door.released.value = true
  applySettings(door, data.settings)
  door.links.value = data.links
  door.maxLive.value = data.max_live
  door.speakWait.value = data.speak_wait_minutes
  door.writeWait.value = data.write_wait_minutes
}

async function load(door: DoorRefs) {
  const asked = door.generation
  try {
    const data = await api('/api/me/guest-links', { decode: decodeGuestLinkList })
    if (asked === door.generation) applyList(door, data)
  } catch (e) {
    if (asked === door.generation && isApiError(e) && e.status === 404) shut(door)
  }
}

async function loadAdmin(door: DoorRefs) {
  const asked = door.generation
  try {
    const data = await api('/api/admin/guests', { decode: decodeGuestAdminOverview })
    if (asked !== door.generation) return
    door.released.value = true
    applySettings(door, data.settings)
    door.adminLinks.value = data.links
    door.adminVisits.value = data.visits
    applyPause(door, data.pause)
    door.adminDenied.value = false
    door.adminReady.value = true
  } catch (e) {
    if (asked !== door.generation) return
    if (isApiError(e) && e.status === 404) shut(door)
    else if (isApiError(e) && e.status === 403) door.adminDenied.value = true
    door.adminReady.value = true
  }
}

async function loadChannel(door: DoorRefs, channelId: string) {
  if (!door.open.value || !channelId) return
  const asked = door.generation
  try {
    const body = await api(`/api/channels/${encodeURIComponent(channelId)}/guests`, { decode: decodeGuestChannelGuests })
    if (asked !== door.generation) return
    const rows = channelGuests(body, channelId)
    door.visits.value = door.visits.value.filter(row => row.channel_id !== channelId).concat(rows)
  } catch (e) {
    if (isApiError(e) && e.status === 404) return
  }
}

function noteArrival(door: DoorRefs, event: unknown, fallbackChannelId = '') {
  if (!door.open.value) return
  const row = arrivalFrom(event, fallbackChannelId)
  if (!row || door.visits.value.some(v => v.id === row.id && v.at === row.at)) return
  door.visits.value = [...door.visits.value, row]
}

async function make(door: DoorRefs, input: LinkRequestInput): Promise<GuestLink | null> {
  const body = linkRequest(input)
  if (!body) return null
  const asked = door.generation
  const link = await api('/api/guest-links', { method: 'POST', json: body, decode: decodeGuestLink })
  if (asked !== door.generation) return null
  door.links.value = [...door.links.value.filter(item => item.id !== link.id), link]
  if (door.adminReady.value && !door.adminDenied.value) {
    door.adminLinks.value = [link, ...door.adminLinks.value.filter(item => item.id !== link.id)]
  }
  return link
}

async function closeLink(door: DoorRefs, id: string): Promise<boolean> {
  try {
    await api(`/api/guest-links/${encodeURIComponent(id)}`, { method: 'DELETE' })
    door.links.value = door.links.value.filter(item => item.id !== id)
    door.adminLinks.value = door.adminLinks.value.filter(item => item.id !== id)
    door.visits.value = door.visits.value.map(row => (row.link_id === id ? { ...row, present: false } : row))
    return true
  } catch {
    return false
  }
}

async function removeGuest(door: DoorRefs, userId: string): Promise<boolean> {
  try {
    await api(`/api/guests/${encodeURIComponent(userId)}`, { method: 'DELETE' })
    door.visits.value = door.visits.value.map(row => (row.id === userId ? { ...row, present: false } : row))
    return true
  } catch {
    return false
  }
}

async function saveSettings(door: DoorRefs, next: GuestSettings): Promise<boolean> {
  const asked = door.generation
  try {
    const saved = await api('/api/admin/guests/settings', { method: 'PUT', json: next, decode: decodeGuestSettings })
    if (asked !== door.generation) return true
    applySettings(door, saved)
    if (!saved.enabled) {
      door.links.value = []
      door.adminLinks.value = []
      door.visits.value = door.visits.value.map(row => ({ ...row, present: false }))
    }
    return true
  } catch {
    return false
  }
}

async function setPause(door: DoorRefs, active: boolean, removeGuests: boolean, hours?: number): Promise<boolean> {
  const body = pauseRequest(active, removeGuests, hours)
  if (!body) return false
  const asked = door.generation
  try {
    const saved = await api('/api/admin/raid/guests', { method: 'PUT', json: body, decode: decodeRaidGuestPause })
    if (asked !== door.generation) return true
    applyPause(door, saved)
    if (body.active && body.remove_guests) {
      door.links.value = []
      door.adminLinks.value = []
      door.visits.value = door.visits.value.map(row => ({ ...row, present: false }))
    }
    return true
  } catch {
    return false
  }
}

export const useGuestDoorStore = defineStore('guestDoor', () => {
  const released = ref(false)
  const enabled = ref(false)
  const who = ref<GuestWho>('create_invites')
  const links = ref<GuestLink[]>([])
  const adminLinks = ref<GuestLink[]>([])
  const adminVisits = ref<GuestVisit[]>([])
  const maxLive = ref(3)
  const speakWait = ref(0)
  const writeWait = ref(0)
  const visits = ref<ChannelGuest[]>([])
  const pause = ref<GuestPause | null>(null)
  const now = ref(Date.now())
  const adminReady = ref(false)
  const adminDenied = ref(false)
  const open = computed(() => released.value && enabled.value)
  const paused = computed(() => pauseActiveAt(pause.value, now.value))
  const door: DoorRefs = {
    released, enabled, who, links, adminLinks, adminVisits, maxLive, speakWait, writeWait, visits, pause, now, adminReady, adminDenied, open,
    generation: 0, tickTimer: null, endTimer: null
  }
  onScopeDispose(() => stopPauseTimers(door))
  return {
    released, enabled, who, links, adminLinks, adminVisits, maxLive, speakWait, writeWait, visits, pause, now, adminReady, adminDenied, open, paused,
    reset: () => reset(door),
    load: () => load(door),
    loadAdmin: () => loadAdmin(door),
    loadChannel: (channelId: string) => loadChannel(door, channelId),
    noteArrival: (event: unknown, fallbackChannelId = '') => noteArrival(door, event, fallbackChannelId),
    notePause: (next: RaidGuestPause | null) => applyPause(door, next),
    make: (input: LinkRequestInput) => make(door, input),
    closeLink: (id: string) => closeLink(door, id),
    removeGuest: (userId: string) => removeGuest(door, userId),
    saveSettings: (next: GuestSettings) => saveSettings(door, next),
    setPause: (active: boolean, removeGuests: boolean, hours?: number) => setPause(door, active, removeGuests, hours)
  }
})
