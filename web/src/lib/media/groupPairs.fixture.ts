// Small groups wired by hand: the members open real groups, and the test decides who gets which handshake.
import * as mls from 'ts-mls'
import { vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import type { MediaTiming } from './bounds'
import { MediaGroup, type MediaStep } from './group'
import { decodeMls, formatOf } from './groupWire.fixture'

export const aliceId = fixtureId(1)
export const bobId = fixtureId(2)
export const carolId = fixtureId(3)
export const daveId = fixtureId(4)
export const eveId = fixtureId(5)
export const channelId = fixtureId(9)
export const everyone = [aliceId, bobId, carolId, daveId]

// Nothing rotates, nobody counts as absent and no tick fires by itself: the clock is
// stepped with setSystemTime and a group looks at it when the test calls maintain().
export const timing: MediaTiming = { rotateMs: 1e9, rotateJitterMs: 0, absentMs: 1e9, heartbeatMs: 5000, maintenanceMs: 1000 }
export const START = Date.UTC(2026, 0, 1)
export const FAKED: ('Date' | 'setTimeout' | 'clearTimeout')[] = ['Date', 'setTimeout', 'clearTimeout']

export async function open(userId: string) {
  const group = await MediaGroup.open(userId, channelId, timing)
  if (!group) throw new Error('expected a media group')
  return group
}

export function kinds(step: MediaStep) {
  return step.wires.filter(wire => wire[1] !== 0x43).map(wire => wire[0] === 0x4d ? 'heartbeat' : formatOf(wire))
}

export function only(step: MediaStep, kind: 'heartbeat' | 'mls_key_package' | 'mls_welcome' | 'mls_public_message'): Uint8Array {
  const found = step.wires.filter(wire => wire[1] !== 0x43).filter(wire => (wire[0] === 0x4d ? 'heartbeat' : formatOf(wire)) === kind)
  if (found.length !== 1 || !found[0]) throw new Error(`expected one ${kind}, got ${found.length}`)
  return found[0]
}

/** A welcome for `offer` from a member that adds it on its own, committer or not. */
export async function sideDoor(group: MediaGroup, offer: Uint8Array): Promise<Uint8Array> {
  const decoded = decodeMls(offer)
  if (decoded?.wireformat !== mls.wireformats.mls_key_package) throw new Error('expected a key package')
  const wires = await (group as unknown as { commit(proposals: unknown[]): Promise<Uint8Array[]> }).commit([{ proposalType: mls.defaultProposalTypes.add, add: { keyPackage: decoded.keyPackage } }])
  const welcome = wires.find(wire => formatOf(wire) === 'mls_welcome')
  if (!welcome) throw new Error('expected a welcome')
  return welcome
}

export function signerOf(offer: Uint8Array): number[] {
  const decoded = decodeMls(offer)
  if (decoded?.wireformat !== mls.wireformats.mls_key_package) throw new Error('expected a key package')
  return [...decoded.keyPackage.leafNode.signaturePublicKey]
}

export async function closeAll(...groups: MediaGroup[]) {
  for (const group of groups) await group.close()
}

/** `first` founds and lets `second` in: a group of two that knows only itself. `shown` is the commit that did it. */
export async function pairOf(firstId: string, secondId: string) {
  const first = await open(firstId)
  const second = await open(secondId)
  const roster = [firstId, secondId]
  await first.sync([firstId])
  await first.sync(roster)
  const added = await first.receive(secondId, only(await second.sync(roster), 'mls_key_package'))
  await second.receive(firstId, only(added, 'mls_welcome'))
  // Each tells the other what it supports, so later ticks carry only what a test is about.
  for (const wire of (await first.maintain()).wires) for (const reply of (await second.receive(firstId, wire)).wires) await first.receive(secondId, reply)
  for (const wire of (await second.maintain()).wires) await first.receive(secondId, wire)
  return [first, second, only(added, 'mls_public_message')] as const
}

/** Alice, Bob and Carol in one group of Alice's. */
export async function threeInOne() {
  vi.useFakeTimers({ toFake: FAKED, now: START })
  const [alice, bob] = await pairOf(aliceId, bobId)
  const carol = await open(carolId)
  const roster = [aliceId, bobId, carolId]
  for (const group of [alice, bob]) await group.sync(roster)
  const offer = only(await carol.sync(roster), 'mls_key_package')
  await bob.receive(carolId, offer)
  const added = await alice.receive(carolId, offer)
  await bob.receive(aliceId, only(added, 'mls_public_message'))
  await carol.receive(aliceId, only(added, 'mls_welcome'))
  return { alice, bob, carol, roster }
}
