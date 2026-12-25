// How long the previous epoch of the same group still opens frames after the
// group moved on (a commit in flight to the slowest member), then its key and
// verifier set are dropped. A member removed by that commit cannot inject
// frames sealed under the epoch it was in any longer. The keys of the group a
// member held before the call regrouped stay open for as long.
export const PREVIOUS_EPOCH_MS = 30_000
// After a commit that only adds or rotates, a member goes on sealing under the
// epoch it left for this long, so receivers have the commit before the first
// frame of the new epoch reaches them. Never after a removal.
export const SEND_GRACE_MS = 1500

// Time-based key lifecycle (see SECURITY.md, "Key lifetime").
// Every member renews its own key once it is this old, by a commit when it leads,
// else by a proposal. Each renewal is a new key for everybody.
export const ROTATE_MS = 30 * 60_000
// Each page draws its own delay in ROTATE_MS +- this, so that a Talk does not renew all its keys at once.
export const ROTATE_JITTER_MS = 2 * 60_000
// A member that showed no sign of life for this long is removed from the group.
export const ABSENT_MS = 20 * 60_000
// Every member signs one tiny liveness message this often (a quarter of ABSENT_MS).
export const HEARTBEAT_MS = 5 * 60_000
// How often the group looks at its clocks.
export const MAINTENANCE_MS = 30_000

export interface MediaTiming {
  rotateMs: number
  rotateJitterMs: number
  maintenanceMs: number
}

export const DEFAULT_TIMING: MediaTiming = {
  rotateMs: ROTATE_MS,
  rotateJitterMs: ROTATE_JITTER_MS,
  maintenanceMs: MAINTENANCE_MS,
}

export const MEDIA_EXPORTER_LABEL = 'mnema-media-v1'
export const FRAME_EPOCH_BYTES = 16

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Lowercase voice-member id. Anything else is not a group member. */
export function mediaUserId(value: string): string | null {
  const id = value.trim().toLowerCase()
  return USER_ID.test(id) ? id : null
}

/** 16-byte id used as the group id, so one channel cannot open another. */
export function mediaGroupId(channelId: string): Uint8Array | null {
  const id = mediaUserId(channelId)
  if (!id) return null
  const hex = id.replace(/-/g, '')
  const out = new Uint8Array(16)
  for (let i = 0; i < 16; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}
