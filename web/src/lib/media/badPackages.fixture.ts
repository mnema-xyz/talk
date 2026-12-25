import { createCommit, defaultCapabilities, defaultCredentialTypes, encode, generateKeyPackageWithKey, getOwnLeafNode, mlsMessageEncoder, type Capabilities, type CiphersuiteImpl, type ClientState, type KeyPackage, type Lifetime, type Proposal, type SignatureKeyPair } from 'ts-mls'
import { keyPackageWire, mlsContext, suite } from './groupTree'
import type { MediaGroup } from './group'
import { isUsableSignatureKey } from './usableKey'
import type { OwnPackage } from './groupParams'

/** 2^255 - 19, the field of X25519. */
export const FIELD = 2n ** 255n - 19n

export function littleEndian(value: bigint, length = 32): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => Number((value >> BigInt(8 * i)) & 0xffn))
}

/** As many extensions as fill `bytes`. */
export const large = (bytes: number) => ({ capabilities: { extensions: Array.from({ length: bytes / 2 }, (_, i) => 0x4000 + i) } })

/** What a package says that an honest page would not. Left out, everything is as usual. */
export interface Odd {
  leafKey?: Uint8Array
  initKey?: Uint8Array
  capabilities?: Partial<Capabilities>
  extensions?: { extensionType: number, extensionData: Uint8Array }[]
  lifetime?: Lifetime
  /** One of the ways to write the neutral element: this signature is good for it, whatever is signed. */
  signatureKey?: Uint8Array
  suiteId?: number
}

/** The suite, except that the keys it hands out are `keys`, in this order. Whatever is signed names those. */
function suiteNaming(cs: CiphersuiteImpl, keys: readonly (Uint8Array | undefined)[], id?: number): CiphersuiteImpl {
  let next = 0
  const exportPublicKey: CiphersuiteImpl['hpke']['exportPublicKey'] = async key => keys[next++] ?? await cs.hpke.exportPublicKey(key)
  return { ...cs, id: (id ?? cs.id) as CiphersuiteImpl['id'], hpke: { ...cs.hpke, exportPublicKey } }
}

/** A key package of `id` that is signed as it should be. */
export async function oddPackage(id: string, odd: Odd = {}): Promise<OwnPackage> {
  const named = suiteNaming(await suite(), [odd.leafKey, odd.initKey], odd.suiteId)
  const signatureKeyPair = odd.signatureKey ? { publicKey: odd.signatureKey, signKey: new Uint8Array(32) } : await named.signature.keygen()
  // The base point, and 1.
  const everywhere = Uint8Array.from([0x58, ...new Array<number>(31).fill(0x66), 1, ...new Array<number>(31).fill(0)])
  return generateKeyPackageWithKey({
    credential: { credentialType: defaultCredentialTypes.basic, identity: new TextEncoder().encode(id) },
    lifetime: odd.lifetime ?? { notBefore: 0n, notAfter: 2n ** 63n - 1n },
    capabilities: { ...defaultCapabilities(), ...odd.capabilities },
    extensions: (odd.extensions ?? []) as never,
    signatureKeyPair,
    cipherSuite: odd.signatureKey ? { ...named, signature: { ...named.signature, sign: () => Promise.resolve(everywhere) } } : named,
  })
}

/** What a test needs of a group beyond its public face. */
export interface Inner { own: OwnPackage, state: ClientState, pending: Map<string, KeyPackage>, cs: CiphersuiteImpl, hello(): Uint8Array | null, commit(proposals: Proposal[], renewal: boolean): Promise<Uint8Array[]> }
export const inner = (group: MediaGroup) => group as unknown as Inner

type Verify = CiphersuiteImpl['signature']['verify']

function judges(group: MediaGroup, by: (real: Verify) => Verify) {
  const { cs } = inner(group)
  Object.assign(group, { cs: { ...cs, signature: { ...cs.signature, verify: by(cs.signature.verify) } } })
}

/** The browser of `group` refuses signatures under keys that are not written as they should be: Firefox, Safari and Node 26 do, Chromium and Node 24 do not. */
export function judgesLikeFirefox(group: MediaGroup) {
  judges(group, real => async (key, message, signature) => isUsableSignatureKey(key) && real(key, message, signature))
}

/** The other way round, whatever Node runs the test. The odd keys here come with a signature that is good for them. */
export function judgesLikeChromium(group: MediaGroup) {
  judges(group, real => async (key, message, signature) => !isUsableSignatureKey(key) || real(key, message, signature))
}

/** The page of `group` offers this package from now on, and no other. */
export function offers(group: MediaGroup, own: OwnPackage) {
  Object.assign(group, { own, hello: () => keyPackageWire(own.publicPackage) })
}

export interface OddKeys { at?: number, key?: Uint8Array, capabilities?: Partial<Capabilities>, signatureKeyPair?: SignatureKeyPair }

/**
 * A commit with nothing in it but new keys for its sender, who holds `state`.
 * The key of the leaf (`at` 0), or of the nth node above it, is `key`.
 */
export async function oddRenewal(state: ClientState, { at = 0, key, capabilities, signatureKeyPair }: OddKeys): Promise<Uint8Array> {
  const cs = await suite()
  let made = 0
  let replaced = ''
  const hpke: CiphersuiteImpl['hpke'] = {
    ...cs.hpke,
    // The library derives the keys of the leaf first, then those of the nodes from the lowest up.
    deriveKeyPair: async (secret) => {
      const pair = await cs.hpke.deriveKeyPair(secret)
      if (made++ === at) replaced = (await cs.hpke.exportPublicKey(pair.publicKey)).join()
      return pair
    },
    exportPublicKey: async (named) => {
      const real = await cs.hpke.exportPublicKey(named)
      return key && real.join() === replaced ? key : real
    },
  }
  const leafNodePatch = { capabilities: { ...getOwnLeafNode(state).capabilities, ...capabilities }, ...(signatureKeyPair ? { signatureKeyPair } : {}) }
  const { commit } = await createCommit({ context: mlsContext({ ...cs, hpke }), state, extraProposals: [], wireAsPublicMessage: true, leafNodePatch })
  return encode(mlsMessageEncoder, commit)
}
