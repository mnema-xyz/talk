// Calls are not persisted (a group lives and dies with its tab), so what must outlive the move to ts-mls 2.x is
// the wire: key packages, welcomes and commits that clients of the previous release (ts-mls 1.x) still send and
// accept while a call has members of both. The bytes in groupV1.fixture.ts come from 1.6.4.
import { webcrypto } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as mls from 'ts-mls'
import { fixtureId } from '../../test-fixtures.fixture'
import { MediaGroup } from './group'
import { mlsContext, newKeyPackage, suite } from './groupTree'
import { decodeMls, encodeMls } from './groupWire.fixture'
import { V1, V2 } from './groupV1.fixture'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

const aliceId = fixtureId(1)
const carolId = fixtureId(3)
const channelId = fixtureId(9)

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'))
const privateKeys = (keys: { init: string, hpke: string, signature: string }): mls.PrivateKeyPackage => ({
  initPrivateKey: bytes(keys.init), hpkePrivateKey: bytes(keys.hpke), signaturePrivateKey: bytes(keys.signature),
})

async function exporter(state: mls.ClientState): Promise<string> {
  const label = 'mnema-media-v1'
  const secret = await mls.mlsExporter(state.keySchedule.exporterSecret, label, bytes(V1.groupId), 16, await suite())
  return Buffer.from(secret).toString('hex')
}

function keyPackageOf(hex: string): mls.KeyPackage {
  const message = decodeMls(bytes(hex))
  if (message?.wireformat !== mls.wireformats.mls_key_package) throw new Error('expected a key package')
  return message.keyPackage
}

describe('wires written by ts-mls 1.x', () => {
  it('open a 1.x welcome and follow the 1.x commit after it, to the same media key', async () => {
    const context = mlsContext(await suite())
    const welcome = decodeMls(bytes(V1.welcome))
    if (welcome?.wireformat !== mls.wireformats.mls_welcome) throw new Error('expected a welcome')
    let state = await mls.joinGroup({ context, welcome: welcome.welcome, keyPackage: keyPackageOf(V1.bob.keyPackage), privateKeys: privateKeys(V1.bob.private) })
    expect(state.groupContext.epoch).toBe(1n)
    expect(await exporter(state)).toBe(V1.epoch1Exporter)
    const commit = decodeMls(bytes(V1.pathCommit))
    if (commit?.wireformat !== mls.wireformats.mls_public_message) throw new Error('expected a public message')
    const processed = await mls.processPublicMessage({ context, state, publicMessage: commit.publicMessage, callback: mls.acceptAll })
    state = processed.newState
    expect(processed.actionTaken).toBe('accept')
    expect(state.groupContext.epoch).toBe(2n)
    expect(await exporter(state)).toBe(V1.epoch2Exporter)
  })

  it('are taken by a group of this release as a new member, who joins it with its 1.x keys', async () => {
    const alice = await MediaGroup.open(aliceId, channelId)
    if (!alice) throw new Error('expected a media group')
    await alice.sync([aliceId])
    const roster = [aliceId, carolId]
    await alice.receive(carolId, bytes(V1.carol.keyPackage), true)
    const step = await alice.sync(roster)
    const welcome = step.wires.map(wire => decodeMls(wire)).find(message => message?.wireformat === mls.wireformats.mls_welcome)
    if (welcome?.wireformat !== mls.wireformats.mls_welcome) throw new Error('expected a welcome for the 1.x member')
    const inside = alice as unknown as { state: mls.ClientState }
    const carol = await mls.joinGroup({ context: mlsContext(await suite()), welcome: welcome.welcome, keyPackage: keyPackageOf(V1.carol.keyPackage), privateKeys: privateKeys(V1.carol.private) })
    expect(carol.groupContext.epoch).toBe(inside.state.groupContext.epoch)
    expect(await exporter(carol)).toBe(await exporter(inside.state))
    await alice.close()
  })

  it('carry a key package lifetime that the default limit of 2.x refuses, which is why the group lifts that limit', async () => {
    const cs = await suite()
    const context = mlsContext(cs)
    const bob = keyPackageOf(V1.bob.keyPackage)
    expect(bob.leafNode.leafNodeSource).toBe(mls.leafNodeSources.key_package)
    const own = await mls.generateKeyPackage({ credential: { credentialType: mls.defaultCredentialTypes.basic, identity: new TextEncoder().encode(aliceId) }, cipherSuite: cs })
    const founded = await mls.createGroup({ context, groupId: bytes(V1.groupId), keyPackage: own.publicPackage, privateKeyPackage: own.privatePackage })
    const add = [{ proposalType: mls.defaultProposalTypes.add, add: { keyPackage: bob } }]
    await expect(mls.createCommit({ context: { cipherSuite: cs, authService: context.authService }, state: founded, extraProposals: add })).rejects.toThrow(/lifetime/i)
    await expect(mls.createCommit({ context, state: founded, extraProposals: add })).resolves.toBeDefined()
  })

  it('are written again byte for byte by this release, so a 1.x client keeps reading what 2.x sends', async () => {
    const context = mlsContext(await suite())
    const welcome = decodeMls(bytes(V2.welcome))
    if (welcome?.wireformat !== mls.wireformats.mls_welcome) throw new Error('expected a welcome')
    const keyPackage = keyPackageOf(V2.bob.keyPackage)
    let state = await mls.joinGroup({ context, welcome: welcome.welcome, keyPackage, privateKeys: privateKeys(V2.bob.private) })
    expect(await exporter(state)).toBe(V2.epoch1Exporter)
    for (const wire of [V2.welcome, V2.addCommit, V2.removeCommit, V2.bob.keyPackage]) {
      const message = decodeMls(bytes(wire))
      expect(Buffer.from(encodeMls(message as mls.MlsMessage)).toString('hex')).toBe(wire)
    }
    const removal = decodeMls(bytes(V2.removeCommit))
    if (removal?.wireformat !== mls.wireformats.mls_public_message) throw new Error('expected a public message')
    state = (await mls.processPublicMessage({ context, state, publicMessage: removal.publicMessage, callback: mls.acceptAll })).newState
    expect(state.groupActiveState.kind).toBe('removedFromGroup')
  })

  it('are refused when a credential is no member id, for every way a credential enters a group', async () => {
    const cs = await suite()
    const context = mlsContext(cs)
    const founder = await newKeyPackage({ credentialType: mls.defaultCredentialTypes.basic, identity: new TextEncoder().encode(aliceId) }, cs)
    const state = await mls.createGroup({ context, groupId: bytes(V1.groupId), keyPackage: founder.publicPackage, privateKeyPackage: founder.privatePackage })
    const strangers = [
      { credentialType: mls.defaultCredentialTypes.basic, identity: new TextEncoder().encode('not-a-member') },
      { credentialType: mls.defaultCredentialTypes.x509, certificates: [new Uint8Array([1, 2, 3])] },
    ]
    for (const credential of strangers) {
      const stranger = await newKeyPackage(credential, cs)
      const add = [{ proposalType: mls.defaultProposalTypes.add, add: { keyPackage: stranger.publicPackage } }]
      await expect(mls.createCommit({ context, state, extraProposals: add })).rejects.toThrow()
    }
  })
})
