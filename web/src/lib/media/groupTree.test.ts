import { webcrypto } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createCommit, createGroup, defaultCredentialTypes, defaultProposalTypes, nodeTypes, type ClientState, type Credential, type Proposal } from 'ts-mls'
import { fixtureId } from '../../test-fixtures.fixture'
import { frameVerifiers, mlsContext, newKeyPackage, suite, treeLeaves } from './groupTree'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

const [annaId, benId] = [fixtureId(1), fixtureId(2)]

it('a renewal changes the key of a leaf, a new tab is another leaf', async () => {
  const cs = await suite()
  const context = mlsContext(cs)
  const pack = (id: string) => newKeyPackage({ credentialType: defaultCredentialTypes.basic, identity: new TextEncoder().encode(id) } as Credential, cs)
  const add = async (): Promise<Proposal> => ({ proposalType: defaultProposalTypes.add, add: { keyPackage: (await pack(benId)).publicPackage } })
  const own = await pack(annaId)
  const founded = await createGroup({ context, groupId: new Uint8Array(16), keyPackage: own.publicPackage, privateKeyPackage: own.privatePackage })
  const both = (await createCommit({ context, state: founded, extraProposals: [await add()] })).newState
  const [first, renewed] = [treeLeaves(both), treeLeaves((await createCommit({ context, state: both, extraProposals: [] })).newState)]
  expect([...first.keys()].sort()).toEqual([annaId, benId])
  expect(renewed.get(benId)).toEqual(first.get(benId))
  expect(renewed.get(annaId)?.signer).toBe(first.get(annaId)?.signer)
  expect([first.get(benId)?.fresh, renewed.get(annaId)?.fresh]).toEqual([true, false])
  expect(renewed.get(annaId)?.key).not.toBe(first.get(annaId)?.key)
  const swap: Proposal[] = [{ proposalType: defaultProposalTypes.remove, remove: { removed: 1 } }, await add()]
  const reloaded = treeLeaves((await createCommit({ context, state: both, extraProposals: swap })).newState)
  expect(reloaded.get(benId)?.signer).not.toBe(first.get(benId)?.signer)
})

it('every member with exactly one leaf is heard under the key of that leaf, and nobody else', async () => {
  const leaf = (id: string, signaturePublicKey: Uint8Array) => ({ nodeType: nodeTypes.leaf, leaf: { credential: { credentialType: defaultCredentialTypes.basic, identity: new TextEncoder().encode(id) }, signaturePublicKey } })
  const key = async () => {
    const pair = await webcrypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
    return new Uint8Array(await webcrypto.subtle.exportKey('raw', pair.publicKey))
  }
  const state = (ratchetTree: unknown[]) => ({ ratchetTree }) as unknown as ClientState
  const verifiers = await frameVerifiers(state([leaf(annaId, await key()), null, leaf(benId, await key()), null, leaf(benId, await key()), null, leaf('not-a-member', await key())]))
  expect([...verifiers?.keys() ?? []]).toEqual([annaId])
  expect(await frameVerifiers(state([leaf(annaId, new Uint8Array(3))]))).toBeNull()
})
