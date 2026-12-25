import {
  createCommit, createGroup, createUpdateProposal, defaultCapabilities, defaultCredentialTypes, defaultProposalTypes, generateKeyPackage, generateKeyPackageWithKey, joinGroup, processPublicMessage, wireformats,
  type Capabilities, type CiphersuiteImpl, type ClientState, type Credential, type GroupContextExtension, type LeafNodePatch, type MlsContext, type Proposal,
} from 'ts-mls'
import { nameOf, packageIdOf, proofOf } from './groupNames'
import { keyPackageWire, mlsContext, newKeyPackage, suite, treeMembers, type OwnPackage } from './groupTree'
import { decodeMls, encodeMls } from './groupWire.fixture'
import { sealHeartbeat } from './heartbeat'
import { importFrameSigner } from './frame'
import { fromBase64, toBase64, type Add } from './lineMessages'

export interface Change { adds?: { id: string, package: string }[], removes?: string[], extra?: Proposal[], leafNodePatch?: LeafNodePatch }
export interface Made { commit: string, welcome: string | undefined, proof: string }

export function credentialOf(id: string): Credential {
  return { credentialType: defaultCredentialTypes.basic, identity: new TextEncoder().encode(id) }
}

/** What makes a leaf larger, and nothing in MLS forbids. */
export function knowing(count: number): Capabilities {
  return { ...defaultCapabilities(), extensions: Array.from({ length: count }, (_, i) => 0x4000 + i) }
}

const decodeText = (text: string) => decodeMls(fromBase64(text) as Uint8Array)

/** A member that does what a test says, with real MLS and without any rule: whoever leads in the tests of those who follow. */
export class RawMember {
  own!: OwnPackage
  state!: ClientState
  private renewal: Uint8Array | null = null
  /** The public key of the last renewal it proposed. */
  renewedKey = new Uint8Array()
  private readonly context: MlsContext

  private constructor(readonly id: string, private readonly groupId: Uint8Array, private readonly cs: CiphersuiteImpl) {
    this.context = mlsContext(cs)
  }

  static async open(id: string, groupId: Uint8Array): Promise<RawMember> {
    const member = new RawMember(id, groupId, await suite())
    await member.renewPackage()
    return member
  }

  async renewPackage(): Promise<string> {
    this.own = await newKeyPackage(credentialOf(this.id), this.cs)
    return this.package
  }

  /** A new package that says it knows `count` kinds of extensions, two bytes each. */
  async renewPackageWithKinds(count: number): Promise<string> {
    this.own = await generateKeyPackage({ credential: credentialOf(this.id), capabilities: knowing(count), lifetime: { notBefore: 0n, notAfter: 2n ** 63n - 1n }, cipherSuite: this.cs })
    return this.package
  }

  /** A new package, properly signed, with a leaf key of the test's choice. */
  async renewPackageWithLeafKey(key: Uint8Array): Promise<string> {
    this.own = await newKeyPackage(credentialOf(this.id), await suiteNaming(key))
    return this.package
  }

  /** A new package with the signature key of the one before, which no page of ours makes. */
  async renewPackageOnly(): Promise<string> {
    const signatureKeyPair = { signKey: this.own.privatePackage.signaturePrivateKey, publicKey: this.own.publicPackage.leafNode.signaturePublicKey }
    this.own = await generateKeyPackageWithKey({ credential: credentialOf(this.id), signatureKeyPair, cipherSuite: this.cs })
    return this.package
  }

  get package(): string {
    return toBase64(keyPackageWire(this.own.publicPackage) as Uint8Array)
  }

  async found(extensions: GroupContextExtension[] = []) {
    this.state = await createGroup({ context: this.context, extensions, groupId: this.groupId, keyPackage: this.own.publicPackage, privateKeyPackage: this.own.privatePackage })
  }

  proof(): Promise<string> {
    return proofOf(this.state.keySchedule.epochAuthenticator)
  }

  leaf(id: string): number {
    return treeMembers(this.state).get(id) as number
  }

  /** Makes a commit and goes on in the state it leads to. */
  async commit({ adds = [], removes = [], extra = [], leafNodePatch = {} }: Change = {}, context = this.context): Promise<Made> {
    const proposals: Proposal[] = removes.map(id => ({ proposalType: defaultProposalTypes.remove, remove: { removed: this.leaf(id) } }))
    for (const { package: text } of adds) {
      const message = decodeText(text)
      if (message?.wireformat !== wireformats.mls_key_package) throw new Error('expected a key package')
      proposals.push({ proposalType: defaultProposalTypes.add, add: { keyPackage: message.keyPackage } })
    }
    const made = await createCommit({ context, state: this.state, extraProposals: [...proposals, ...extra], leafNodePatch, wireAsPublicMessage: true, ratchetTreeExtension: true })
    this.state = made.newState
    return { commit: toBase64(encodeMls(made.commit)), welcome: made.welcome && toBase64(encodeMls(made.welcome)), proof: await this.proof() }
  }

  /** Proposes the renewal of its key, and holds the new one ready for a commit that takes it. */
  async propose(leafNodePatch: LeafNodePatch = {}, cs = this.cs): Promise<string> {
    const made = await createUpdateProposal({ context: mlsContext(cs), state: this.state, wireAsPublicMessage: true, leafNodePatch })
    this.state = made.newState
    this.renewal = made.newLeafKeypair.hpkePrivateKey
    this.renewedKey = made.newLeafKeypair.hpkePublicKey as Uint8Array<ArrayBuffer>
    return toBase64(encodeMls(made.message))
  }

  /** The next commit does not take up what it proposed. */
  forget() {
    this.renewal = null
  }

  /** Follows a commit, or takes somebody's proposal. */
  async take(text: string) {
    const message = decodeText(text)
    if (message?.wireformat !== wireformats.mls_public_message) throw new Error('expected a public message')
    let state = this.state
    if (this.renewal && message.publicMessage.content.contentType === 3) {
      state = { ...state, privatePath: { ...state.privatePath, privateKeys: { ...state.privatePath.privateKeys, [this.leaf(this.id) * 2]: this.renewal } } }
      this.renewal = null
    }
    this.state = (await processPublicMessage({ context: this.context, state, publicMessage: message.publicMessage, callback: () => 'accept' })).newState
  }

  async join(text: string) {
    const message = decodeText(text)
    if (message?.wireformat !== wireformats.mls_welcome) throw new Error('expected a welcome')
    this.state = await joinGroup({ context: this.context, welcome: message.welcome, keyPackage: this.own.publicPackage, privateKeys: this.own.privatePackage })
  }

  async beat(at: number): Promise<string> {
    const signer = await importFrameSigner(this.state.signaturePrivateKey) as CryptoKey
    return toBase64(await sealHeartbeat(signer, this.groupId, this.id, Number(this.state.groupContext.epoch), at) as Uint8Array)
  }
}

/** The context of a lead that changes the secret of the path in every welcome: what it seals is joiner secret, path secret, PSKs (RFC 9420, 12.4.3.1). */
export async function spoilingPathSecrets(secret: Uint8Array | null): Promise<MlsContext> {
  const cs = await suite()
  const seal: CiphersuiteImpl['hpke']['seal'] = (key, plaintext, info, aad) => {
    if (!new TextDecoder().decode(info).includes('MLS 1.0 Welcome')) return cs.hpke.seal(key, plaintext, info, aad)
    const [joiner, rest] = [plaintext.slice(0, 33), plaintext.slice(33)]
    if (rest[0] !== 1) throw new Error('expected a path secret')
    return cs.hpke.seal(key, new Uint8Array([...joiner, ...secret ? [1, secret.byteLength, ...secret] : [0], ...rest.slice(34)]), info, aad)
  }
  return mlsContext({ ...cs, hpke: { ...cs.hpke, seal } })
}

/** The suite of somebody who names `key` instead of the first key it makes. */
export async function suiteNaming(key: Uint8Array): Promise<CiphersuiteImpl> {
  const cs = await suite()
  let left: Uint8Array | null = key
  const exportPublicKey: CiphersuiteImpl['hpke']['exportPublicKey'] = async (own) => {
    const chosen = left ?? await cs.hpke.exportPublicKey(own)
    left = null
    return chosen
  }
  return { ...cs, hpke: { ...cs.hpke, exportPublicKey } }
}

/** The context of a maker whose commit names `key` for its leaf (`at` 0), or for the lowest node above that. */
export async function spoilingNodeKey(key: Uint8Array, at = 1): Promise<MlsContext> {
  const cs = await suite()
  let made = 0
  let replaced = ''
  const hpke: CiphersuiteImpl['hpke'] = {
    ...cs.hpke,
    // ts-mls derives the keys of the leaf first, then those of the nodes from the lowest up.
    deriveKeyPair: async (secret) => {
      const pair = await cs.hpke.deriveKeyPair(secret)
      if (made++ === at) replaced = (await cs.hpke.exportPublicKey(pair.publicKey)).join()
      return pair
    },
    exportPublicKey: async (own) => {
      const real = await cs.hpke.exportPublicKey(own)
      return real.join() === replaced ? key : real
    },
  }
  return mlsContext({ ...cs, hpke })
}

export async function named(adds: { id: string, package: string }[]): Promise<Add[]> {
  return Promise.all(adds.map(async add => ({ user_id: add.id, package_id: await packageIdOf(fromBase64(add.package) as Uint8Array) })))
}

export { nameOf }
