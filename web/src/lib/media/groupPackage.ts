import { contentTypes, defaultProposalTypes, isDefaultProposal, wireformats, type Credential, type KeyPackage, type LeafNode } from 'ts-mls'
import { decodeText, type Follower } from './groupFollow'
import { packageIdOf } from './groupNames'
import { credentialIdentity, keyPackageWire, newKeyPackage, type OwnPackage } from './groupTree'
import { isUsableLeaf, isUsablePackage } from './groupUsable'
import { toBase64 } from './lineMessages'

// What members hand in, as it goes over the server: the key packages with which
// they ask to be let in, and the renewals of their keys.

/** One of mine. */
export interface Package { own: OwnPackage, text: string, id: string, signer: string }
/** One of somebody else that can be used. */
export interface Offer extends Renewal { keyPackage: KeyPackage }
/** A new key for a leaf. */
export interface Renewal { text: string, signer: string, key: string }

const keysOf = (leaf: LeafNode) => ({ signer: leaf.signaturePublicKey.join(), key: leaf.hpkePublicKey.join() })

export async function newPackage(credential: Credential, { cs }: Follower): Promise<Package> {
  const own = await newKeyPackage(credential, cs)
  const wire = keyPackageWire(own.publicPackage) as Uint8Array
  return { own, text: toBase64(wire), id: await packageIdOf(wire), signer: keysOf(own.publicPackage.leafNode).signer }
}

/** The package a member waits with, or null for one that is not its own or that the others could not go on with. */
export function readOffer(id: string, text: string): Offer | null {
  const message = decodeText(text)
  if (message?.wireformat !== wireformats.mls_key_package) return null
  const { keyPackage } = message
  const again = keyPackageWire(keyPackage)
  if (!again || toBase64(again) !== text || credentialIdentity(keyPackage.leafNode.credential) !== id) return null
  return isUsablePackage(keyPackage) ? { text, ...keysOf(keyPackage.leafNode), keyPackage } : null
}

/** The renewal a member proposes, or null for something else, or one with a leaf that the others would refuse. Whether it signed that only MLS can say. */
export function readRenewal(id: string, text: string): Renewal | null {
  const message = decodeText(text)
  if (message?.wireformat !== wireformats.mls_public_message) return null
  const { content } = message.publicMessage
  if (content.contentType !== contentTypes.proposal || !isDefaultProposal(content.proposal) || content.proposal.proposalType !== defaultProposalTypes.update) return null
  const { leafNode } = content.proposal.update
  return credentialIdentity(leafNode.credential) === id && isUsableLeaf(leafNode) ? { text, ...keysOf(leafNode) } : null
}
