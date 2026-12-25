// The documents state numbers that the code defines elsewhere; a test that
// imports the constant stays green when the sentence goes wrong. These pin the
// sentences to the constants, so a sentence and its constant cannot drift apart
// again (H-L3-07).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ABSENT_MS, HEARTBEAT_MS, MAINTENANCE_MS, PREVIOUS_EPOCH_MS, ROTATE_JITTER_MS, ROTATE_MS, SEND_GRACE_MS } from './lib/media/bounds'
import { FRAME_OVERHEAD_BYTES } from './lib/media/frame'
import { HEARTBEAT_BYTES } from './lib/media/heartbeat'
import { AWAY_MS, MISSING_MS, OTHER_KEY_MS, OWN_KEY_MS, SILENT_MS, WORD_MS } from './lib/media/ownClock'
import { LEASE_MS } from './lib/media/sendPermit'

const root = join(import.meta.dirname, '..', '..')
const doc = (path: string) => readFileSync(join(root, path), 'utf8').replace(/\s+/g, ' ')

describe('numbers in the documents against the code', () => {
  it('SECURITY.md: how long a state that was left still opens frames', () => {
    expect(doc('SECURITY.md')).toContain(`A state that was left still opens frames for ${PREVIOUS_EPOCH_MS / 1000} seconds`)
    expect(doc('SECURITY.md')).toContain(`goes on under the old one for ${SEND_GRACE_MS / 1000} seconds`)
  })

  it('doc/architecture.md: the export holds participation in an anonymous poll, never the choice', () => {
    expect(doc('doc/architecture.md')).not.toContain('has no entry for anonymous polls')
  })

  // An empty DTX frame sealed is the overhead plus one or two payload bytes.
  it('doc/architecture.md: the size of a sealed empty DTX frame', () => {
    const stated = Number(/sealed, each would be (\d+) bytes of overhead/.exec(doc('doc/architecture.md'))?.[1])
    expect(stated).toBe(FRAME_OVERHEAD_BYTES)
  })

  // The alert's threshold is read from the rule; the document and the alert's summary must name it and its share of the 1g compose default.
  it('doc/operations.md and the alert: the memory threshold as a share of the default limit', () => {
    const limit = /mem_limit: \$\{APP_MEM_LIMIT:-(\d+)g\}/.exec(doc('docker-compose.yml'))?.[1]
    const mb = Number(/process_resident_memory_bytes > (\d+)e6/.exec(doc('deploy/monitoring/mnema-alerts.yml'))?.[1])
    const share = Math.round(((mb * 1e6) / (Number(limit) * 2 ** 30)) * 100)
    expect(doc('doc/operations.md')).toContain(`above ${mb} MB (about ${share}% of the default limit)`)
    expect(doc('deploy/monitoring/mnema-alerts.yml')).toContain(`above ${mb} MB (about ${share}% of the default 1g`)
  })

  // The latest an awake lead renews its key: the period, its jitter and the look at the clock that notices it.
  it('SECURITY.md: how long a key is in use', () => {
    const minutes = (ms: number) => ms / 60_000
    expect(doc('SECURITY.md')).toContain(`renews its own key ${minutes(ROTATE_MS)} minutes after the last time, plus or minus a random two minutes`)
    expect(ROTATE_JITTER_MS).toBe(2 * 60_000)
    expect(doc('SECURITY.md')).toContain(`a key is in use for at most ${minutes(ROTATE_MS + ROTATE_JITTER_MS + MAINTENANCE_MS)} minutes`)
    expect(doc('SECURITY.md')).toContain(`under the same key for more than ${minutes(OWN_KEY_MS)} minutes`)
  })

  it('SECURITY.md: when a page stops sending, and when it comes back with a new leaf', () => {
    expect(doc('SECURITY.md')).toContain(`was not connected for ${MISSING_MS / 1000} seconds in total, when no heartbeat proves that a member was there in the last ${SILENT_MS / 60_000} minutes, `
      + `when its own key is older than ${OWN_KEY_MS / 60_000} minutes or another's older than ${OTHER_KEY_MS / 60_000}, or when it has heard nothing from the server for ${WORD_MS / 1000} seconds`)
    expect(doc('SECURITY.md')).toContain(`gets leave for at most ${LEASE_MS / 1000} seconds at a time`)
    expect(doc('SECURITY.md')).toContain(`away for more than ${AWAY_MS / 1000} seconds in total comes back with a new leaf`)
  })

  it('SECURITY.md: heartbeats and silence', () => {
    expect(doc('SECURITY.md')).toContain(`signs a ${HEARTBEAT_BYTES}-byte heartbeat (group, id, epoch, increasing time) with its leaf key about every ${HEARTBEAT_MS / 60_000} minutes`)
    expect(doc('SECURITY.md')).toContain(`was not heard for ${ABSENT_MS / 60_000} minutes is taken out`)
    expect(doc('SECURITY.md')).toContain(`gave a sign of life in the last ${(ABSENT_MS - MAINTENANCE_MS) / 60_000} minutes`)
  })
})
