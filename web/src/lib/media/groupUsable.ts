import { encode, keyPackageEncoder, nodeTypes, protocolVersions, type ClientState, type KeyPackage, type LeafNode } from 'ts-mls'
import { keyPackageWire } from './groupTree'
import { isUsableKey, isUsableSignatureKey } from './usableKey'

/**
 * The most a key package, or a leaf, may take; ours take 358 to 524 bytes. A
 * welcome holds all leaves and has to fit into one handshake (HANDSHAKE_MAX_BYTES).
 */
export const PACKAGE_MAX_BYTES = 640

/** Whether this package can be used: all members judge its keys alike and can encrypt to them, and it leaves room for the others. */
export function isUsablePackage(keyPackage: KeyPackage): boolean {
  // Null for one that the library reads but cannot write.
  const wire = keyPackageWire(keyPackage)
  return wire !== null && wire.byteLength <= PACKAGE_MAX_BYTES && isUsableKey(keyPackage.initKey) && hasUsableKeys(keyPackage.leafNode)
}

function hasUsableKeys({ hpkePublicKey, signaturePublicKey }: LeafNode): boolean {
  return isUsableKey(hpkePublicKey) && isUsableSignatureKey(signaturePublicKey)
}

function isUsableLeaf(leafNode: LeafNode): boolean {
  if (!hasUsableKeys(leafNode)) return false
  // The library offers no encoder for a leaf alone.
  const alone = { version: protocolVersions.mls10, cipherSuite: 1, initKey: new Uint8Array(), leafNode, extensions: [], signature: new Uint8Array() }
  return encode(keyPackageEncoder, alone as KeyPackage).byteLength <= PACKAGE_MAX_BYTES
}

/** The leaves (by index) that cannot be used, and those under a node whose key cannot be. A version before this one may have let one in. */
export function unusableLeaves(state: ClientState): Set<number> {
  const leaves = new Set<number>()
  state.ratchetTree.forEach((node, index) => {
    if (!node || (node.nodeType === nodeTypes.leaf ? isUsableLeaf(node.leaf) : isUsableKey(node.parent.hpkePublicKey))) return
    // A node at height h stands in the middle of the 2^h leaves below it, which have the even places; a leaf stands alone.
    const reach = (~index & (index + 1)) - 1
    for (let at = index - reach; at <= index + reach; at += 2) if (state.ratchetTree[at]) leaves.add(at / 2)
  })
  return leaves
}
