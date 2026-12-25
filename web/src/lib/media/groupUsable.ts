import { encode, keyPackageEncoder, nodeTypes, protocolVersions, type ClientState, type KeyPackage, type LeafNode } from 'ts-mls'
import { keyPackageWire } from './groupTree'
import { isUsableKey, isUsableSignatureKey } from './usableKey'

/**
 * The most a key package, or a leaf, may take; ours take 479 at most. A
 * welcome holds all leaves and has a limit too.
 */
export const PACKAGE_MAX_BYTES = 640

/** Whether this package can be used: all members judge its keys alike and can encrypt to them, and it leaves room for the others. */
export function isUsablePackage(keyPackage: KeyPackage): boolean {
  const wire = keyPackageWire(keyPackage)
  return wire !== null && wire.byteLength <= PACKAGE_MAX_BYTES && isUsableKey(keyPackage.initKey) && hasUsableKeys(keyPackage.leafNode)
}

function hasUsableKeys({ hpkePublicKey, signaturePublicKey }: LeafNode): boolean {
  return isUsableKey(hpkePublicKey) && isUsableSignatureKey(signaturePublicKey)
}

/** The same for a leaf alone, as a member's renewal or the tree brings it. */
export function isUsableLeaf(leafNode: LeafNode): boolean {
  if (!hasUsableKeys(leafNode)) return false
  // The library offers no encoder for a leaf alone.
  const alone = { version: protocolVersions.mls10, cipherSuite: 1, initKey: new Uint8Array(), leafNode, extensions: [], signature: new Uint8Array() }
  try {
    return encode(keyPackageEncoder, alone as KeyPackage).byteLength <= PACKAGE_MAX_BYTES
  } catch {
    // It was read, but cannot be written.
    return false
  }
}

/**
 * Whether a group can go on from this state: all members can use every leaf
 * and every node of the tree, and the group itself carries nothing that would
 * make every welcome larger.
 */
export function canGoOn({ ratchetTree, groupContext }: ClientState): boolean {
  return groupContext.extensions.length === 0 && ratchetTree.every(node =>
    !node || (node.nodeType === nodeTypes.leaf ? isUsableLeaf(node.leaf) : isUsableKey(node.parent.hpkePublicKey)))
}
