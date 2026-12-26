import { readItem, writeItem } from '../shared/lib/voicePlayback'

// When this device may offer a Talk's bell again. Kept per account and Talk, and
// gone at sign-out.
const PREFIX = 'mnema_talk_notice_offer:'
const DAY_MS = 24 * 60 * 60 * 1000

/** An offer nobody answers comes at most once a day. */
export const OFFER_SHOWN_MS = DAY_MS
/** "Not now" holds for this long. */
export const OFFER_DECLINED_MS = 30 * DAY_MS

const key = (userId: string, channelId: string) => `${PREFIX}${userId}:${channelId}`
const quietUntil = (userId: string, channelId: string) => Number(readItem(key(userId, channelId))) || 0

export function mayOfferBell(userId: string, channelId: string): boolean {
  return Date.now() >= quietUntil(userId, channelId)
}

/** Keeps the offer away for the given time; never shortens a longer wait. */
export function holdBellOffer(userId: string, channelId: string, ms: number) {
  writeItem(key(userId, channelId), String(Math.max(quietUntil(userId, channelId), Date.now() + ms)))
}

export function clearBellOffers() {
  try {
    const stale: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const stored = localStorage.key(i)
      if (stored?.startsWith(PREFIX)) stale.push(stored)
    }
    stale.forEach(stored => localStorage.removeItem(stored))
  } catch {
    // Storage blocked: nothing was kept.
  }
}
