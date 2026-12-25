import {
  defaultCredentialTypes,
  defaultKeyPackageEqualityConfig,
  defaultKeyRetentionConfig,
  defaultLifetimeConfig,
  defaultPaddingConfig,
  encode,
  generateKeyPackage,
  isDefaultCredential,
  getCiphersuiteImpl,
  mlsMessageEncoder,
  leafNodeSources,
  nodeTypes,
  protocolVersions,
  zeroOutUint8Array,
  type AuthenticationService,
  type CiphersuiteImpl,
  type ClientState,
  type Credential,
  type MlsContext,
  type KeyPackage,
  type Lifetime,
  type PrivateKeyPackage,
  wireformats,
} from 'ts-mls'
import { mediaUserId } from './bounds'
import { importFrameVerifier } from './frame'

let suitePromise: Promise<CiphersuiteImpl> | null = null

export function suite(): Promise<CiphersuiteImpl> {
  suitePromise ??= getCiphersuiteImpl('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519')
  return suitePromise
}

export function credentialIdentity(credential: Credential): string | null {
  if (!isDefaultCredential(credential) || credential.credentialType !== defaultCredentialTypes.basic) return null
  const text = new TextDecoder().decode(credential.identity)
  return mediaUserId(text) === text ? text : null
}

/** Accepts a credential only when it is a basic one that names a valid media user id. */
const authService: AuthenticationService = {
  batchSize: 64,
  validateCredentialBatch(batches) {
    for (const batch of batches) {
      for (const { credential } of batch) {
        if (credentialIdentity(credential) === null) return Promise.resolve({ kind: 'error', error: 'credential is not a media user id' })
      }
    }
    return Promise.resolve({ kind: 'ok' })
  },
}

/**
 * A package is good for one join and the group renews its keys itself, so no
 * date may make a client with a wrong clock fail to add or join: the library's
 * own default is a window of about two weeks, and it refuses longer ones.
 */
const MAX_LIFETIME = 2n ** 63n - 1n
const OPEN_LIFETIME: Lifetime = { notBefore: 0n, notAfter: MAX_LIFETIME }

/** A key package of mine, with what only I may have. */
export interface OwnPackage { publicPackage: KeyPackage, privatePackage: PrivateKeyPackage }

export function newKeyPackage(credential: Credential, cipherSuite: CiphersuiteImpl): Promise<OwnPackage> {
  return generateKeyPackage({ credential, lifetime: OPEN_LIFETIME, cipherSuite })
}

/** What every call into ts-mls needs: the suite, the credential check, and the retention and padding defaults. */
export function mlsContext(cipherSuite: CiphersuiteImpl): MlsContext {
  return {
    cipherSuite,
    authService,
    clientConfig: {
      keyRetentionConfig: defaultKeyRetentionConfig,
      lifetimeConfig: { ...defaultLifetimeConfig, maximumTotalLifetime: MAX_LIFETIME },
      keyPackageEqualityConfig: defaultKeyPackageEqualityConfig,
      paddingConfig: defaultPaddingConfig,
    },
  }
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let i = 0; i < left.byteLength; i++) if (left[i] !== right[i]) return false
  return true
}

export function wipeConsumed(consumed: Uint8Array[]) {
  for (const secret of consumed) zeroOutUint8Array(secret)
}

export function treeMembers(state: ClientState): Map<string, number> {
  const members = new Map<string, number>()
  state.ratchetTree.forEach((node, index) => {
    if (!node || node.nodeType !== nodeTypes.leaf || index % 2 !== 0) return
    const id = credentialIdentity(node.leaf.credential)
    if (id) members.set(id, index / 2)
  })
  return members
}

/** What tells a leaf from another one (its signature key stays the same for as long as it lives), and its key now, which changes with every renewal. */
export interface Leaf {
  signer: string
  key: string
  /** It is still as its key package made it: not renewed since its member was let in. */
  fresh?: boolean
}

/** The leaf of every member of the tree. */
export function treeLeaves(state: ClientState): Map<string, Leaf> {
  const leaves = new Map<string, Leaf>()
  for (const [id, index] of treeMembers(state)) {
    const node = state.ratchetTree[index * 2]
    if (node?.nodeType === nodeTypes.leaf) leaves.set(id, { signer: node.leaf.signaturePublicKey.join(), key: node.leaf.hpkePublicKey.join(), fresh: node.leaf.leafNodeSource === leafNodeSources.key_package })
  }
  return leaves
}

/** The keys something is encrypted to: those of the leaves and of the nodes above them. */
export function treeKeys(state: ClientState): Set<string> {
  return new Set(state.ratchetTree.flatMap(node => node ? [(node.nodeType === nodeTypes.leaf ? node.leaf : node.parent).hpkePublicKey.join()] : []))
}

/** Every leaf's identity, in tree order: a repeated or unreadable one stays visible ('' for unreadable). */
export function leafIdentities(state: ClientState): string[] {
  const ids: string[] = []
  state.ratchetTree.forEach((node, index) => {
    if (node && node.nodeType === nodeTypes.leaf && index % 2 === 0) ids.push(credentialIdentity(node.leaf.credential) ?? '')
  })
  return ids
}

function singleSignatureKeys(state: ClientState): Map<string, Uint8Array> {
  const leaves = new Map<string, Uint8Array[]>()
  state.ratchetTree.forEach((node, index) => {
    if (!node || node.nodeType !== nodeTypes.leaf || index % 2 !== 0) return
    const id = credentialIdentity(node.leaf.credential)
    if (id) leaves.set(id, [...(leaves.get(id) ?? []), node.leaf.signaturePublicKey])
  })
  const single = new Map<string, Uint8Array>()
  for (const [id, keys] of leaves) {
    if (keys.length === 1 && keys[0]) single.set(id, keys[0])
  }
  return single
}

/**
 * Each member's frame verifying key, from its leaf's signature key. An id that
 * holds more than one leaf gets none: which of its leaves signed a frame could
 * not be told apart.
 */
export async function frameVerifiers(state: ClientState): Promise<Map<string, CryptoKey> | null> {
  const single = singleSignatureKeys(state)
  const verifiers = new Map<string, CryptoKey>()
  for (const [id, keyBytes] of single) {
    const key = await importFrameVerifier(keyBytes)
    if (!key) return null
    verifiers.set(id, key)
  }
  return verifiers
}

/** The wire of a key package: the MLS message that offers it. Null for one that the library reads but cannot write. */
export function keyPackageWire(keyPackage: KeyPackage): Uint8Array | null {
  try {
    return encode(mlsMessageEncoder, { version: protocolVersions.mls10, wireformat: wireformats.mls_key_package, keyPackage })
  } catch {
    return null
  }
}
