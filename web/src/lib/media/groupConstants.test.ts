// The numbers SECURITY.md ("Voice and screenshare") states about the media group, as literals, so that a change
// of a constant fails here and sends the person who changed it to the sentence that is no longer true. The
// other tests import these constants and so cannot notice a change.
import { describe, expect, it } from 'vitest'
import { ABSENT_MS, HEARTBEAT_MS, MAINTENANCE_MS, PREVIOUS_EPOCH_MS, ROTATE_JITTER_MS, ROTATE_MS, SEND_GRACE_MS } from './bounds'

const SECOND = 1000
const MINUTE = 60 * SECOND

describe('the constants of the media group that SECURITY.md states', () => {
  it('key lifetime: 30 minutes, plus or minus 2 minutes; a heartbeat every 5; absent after 20; the maintenance tick every 30 seconds', () => {
    expect([ROTATE_MS, ROTATE_JITTER_MS, HEARTBEAT_MS, ABSENT_MS, MAINTENANCE_MS]).toEqual([30 * MINUTE, 2 * MINUTE, 5 * MINUTE, 20 * MINUTE, 30 * SECOND])
  })

  it('the previous epoch opens frames for 30 seconds; the sender keeps the epoch it left for 1.5 seconds after a commit that removes nobody', () => {
    expect([PREVIOUS_EPOCH_MS, SEND_GRACE_MS]).toEqual([30 * SECOND, 1500])
  })
})
