// A line can be connected and still carry nothing: packets of a member arrive, or my microphone picks up sound, and not
// one frame reaches the worker that opens and seals them. Nobody is told by the browser, and nothing about the keys is
// wrong, so the call looks healthy while members do not hear each other. What the connection counts gives it away; a new
// connection is the way out, and the call takes it by itself.
import { mediaCall } from '../../../lib/media/api'
import { clock } from '../../../lib/media/clock'
import type { MediaStat } from '../../lib/mediaStats'
import type { Cx } from './state'

/** How long a line must have had something to carry before it counts as dead; a slow start takes one or two seconds. */
export const DEAD_AFTER_MS = 6000
/** About a second of sealed sound. Counted in payload, not packets: empty ones make no frame, and nobody may drive others to new connections with them. */
const LEAST_BYTES = 5000
/** The energy of a spoken word; a muted or gated microphone has none. */
const LEAST_ENERGY = 1e-3
/** A new connection interrupts the member's call for a moment, so it is no cure to repeat for ever. */
export const RENEWALS_PER_CALL = 3
export const RENEWAL_GAP_MS = 60_000

interface Load { mid: string, incoming: boolean, amount: number, least: number }

/** What each audio line has had to carry so far: sound that came in, sound that is to go out. */
function loads(stats: MediaStat[]): Load[] {
  const energy = new Map(stats.filter(stat => stat.type === 'media-source').map(stat => [stat.id, stat.totalAudioEnergy ?? 0]))
  return stats.flatMap((stat): Load[] => {
    if (stat.kind !== 'audio' || !stat.mid) return []
    if (stat.type === 'inbound-rtp') return [{ mid: stat.mid, incoming: true, amount: stat.bytesReceived ?? 0, least: LEAST_BYTES }]
    if (stat.type === 'outbound-rtp') return [{ mid: stat.mid, incoming: false, amount: energy.get(stat.mediaSourceId ?? '') ?? 0, least: LEAST_ENERGY }]
    return []
  })
}

/** Counts the dead audio lines of one connection from one report to the next. */
export function deadLineCounter() {
  const seen = new Map<string, { at: number, from: number, amount: number, moves: number }>()
  return (conn: Pick<RTCPeerConnection, 'connectionState' | 'getTransceivers'>, stats: MediaStat[], now: number): number => {
    if (conn.connectionState !== 'connected') return 0
    const lines = new Map(conn.getTransceivers().map(line => [line.mid, line]))
    return loads(stats).filter(({ mid, incoming, amount, least }) => {
      const line = lines.get(mid)
      if (!line || (mediaCall().carried?.(incoming ? line.receiver : line.sender) ?? true)) return false
      const key = `${incoming ? 'in' : 'out'} ${mid}`
      // The wait starts when the line gets something to carry (somebody unmutes after an hour), and one look that finds
      // it moving is not enough: the first frame may be on its way to the worker right now.
      const before = seen.get(key)
      const since = before && (before.moves > 0 || amount > before.amount) ? before : { at: now, from: amount, amount, moves: 0 }
      if (amount > since.amount) since.moves++
      since.amount = amount
      seen.set(key, since)
      return since.moves > 1 && now - since.at >= DEAD_AFTER_MS && amount - since.from >= least
    }).length
  }
}

/** Watches the reports of a new connection, and renews it when it has dead lines. */
export function watchDeadLines({ chat, st }: Cx) {
  const count = deadLineCounter()
  return (conn: RTCPeerConnection, report: RTCStatsReport) => {
    const now = clock.now()
    const lines = count(conn, [...report.values()], now)
    if (!lines || st.renewals.count >= RENEWALS_PER_CALL) return
    if (st.renewals.count > 0 && now - st.renewals.at < RENEWAL_GAP_MS) return
    st.renewals = { count: st.renewals.count + 1, at: now }
    chat.sendWSEvent('webrtc_diag', { event: 'dead_lines', lines, renewal: st.renewals.count })
    // A resume goes on with a media connection that stands: this one must not be kept.
    st.mediaEnded = true
    chat.renewConnection()
  }
}
