import { contentTypes, decode, defaultProposalTypes, isDefaultProposal, joinGroup, mlsMessageDecoder, nodeTypes, processPublicMessage, wireformats, zeroOutUint8Array, type CiphersuiteImpl, type ClientState, type IncomingMessageCallback, type KeyPackage, type MlsContext, type MlsMessage, type Welcome } from 'ts-mls'
import { epochMaterial, stateSecrets, type EpochMaterial } from './groupKeys'
import { nameOf, packageIdOf, proofOf } from './groupNames'
import { credentialIdentity, keyPackageWire, mlsContext, treeKeys, treeLeaves, treeMembers, wipeConsumed, type Leaf, type OwnPackage } from './groupTree'
import { canGoOn } from './groupUsable'
import { fromBase64, toBase64, type Claim, type ServerBodies } from './lineMessages'

// From one state of the media group to the next (doc/talk-lead.md). A member
// takes a commit only if its content is what the server was told about it, and
// if it leads to the state that was named. Everything else comes back as null:
// the member cannot follow, and says so.

type Taken = ServerBodies['media_commit']
type CommitProposals = Extract<Parameters<IncomingMessageCallback>[0], { kind: 'commit' }>['proposals']

/** Who follows, and in which group. */
export interface Follower { userId: string, groupId: Uint8Array, cs: CiphersuiteImpl }

/** A state a member holds. */
export interface Held {
  claim: Claim
  name: string
  state: ClientState
  leaves: ReadonlyMap<string, Leaf>
  material: EpochMaterial
}

/** What a member knows by itself when it judges a commit. */
export interface Knowledge {
  /** The package the server passed on for a member before. */
  packageOf(id: string): string | undefined
  /** The renewal it proposed in this state. */
  proposalOf(id: string): string | undefined
  /** The leaf keys of the packages that wait, by member. */
  waitingKeys(): Iterable<[string, string]>
  /** This leaf was in a group of mine before: its package is used up. */
  isUsed(signer: string): boolean
  /** I know better than to remove this member. */
  refusesRemoval(id: string): boolean
}

interface Content {
  adds: Map<string, { signer: string, wire: string }>
  removes: Set<string>
  renews: Set<string>
}

/** Follows a commit that starts from the state `held`, which must not be used afterwards. */
export async function followCommit(me: Follower, held: Held, taken: Taken, knowledge: Knowledge): Promise<Held | null> {
  try {
    const processed = await processCommit(me, held, taken, knowledge)
    if (!processed) return null
    const { content, state } = processed
    const next = await holdNamed(me, state, taken, held.claim.run)
    const taking = next && await isAsNamed(content, taken, knowledge) && changesOnly(held.leaves, next.leaves, content, taken.by) && !takesKeys(held.state, state, content, knowledge)
    if (!taking) wipe(state, held.state)
    return taking ? next : null
  } catch {
    return null
  }
}

/** Takes the state a welcome leads to, which was made for the package `own`. */
export async function joinWelcome(me: Follower, own: OwnPackage, taken: Taken, run: string): Promise<Held | null> {
  try {
    const welcome = decodeText(taken.welcome)
    if (welcome?.wireformat !== wireformats.mls_welcome) return null
    const state = await join(me, own, welcome.welcome)
    const next = await holdNamed(me, state, taken, run)
    if (next?.leaves.has(taken.by) && taken.by !== me.userId && holdsItsPath(state)) return next
    wipe(state)
    return null
  } catch {
    return null
  }
}

/** Forgets the secrets of a state, except those that `kept` goes on using. */
export function wipe(state: ClientState, kept?: ClientState) {
  const still = new Set(kept ? stateSecrets(kept) : [])
  for (const secret of stateSecrets(state)) if (!still.has(secret)) zeroOutUint8Array(secret)
}

/**
 * The welcome gave me the private key of every node above me that others encrypt
 * to for me. Without one the state looks right, but I could not follow the next
 * commit from another part of the tree, and would blame its maker.
 */
function holdsItsPath({ ratchetTree, privatePath: { leafIndex, privateKeys } }: ClientState): boolean {
  return ratchetTree.every((node, index) => {
    if (node?.nodeType !== nodeTypes.parent || node.parent.unmergedLeaves.includes(leafIndex)) return true
    // A node at height h ends in h ones, and the leaves below it share the bits before these and one more.
    const shared = Math.log2((index + 1) & -(index + 1)) + 1
    return index >> shared !== (2 * leafIndex) >> shared || index in privateKeys
  })
}

function join(me: Follower, own: OwnPackage, welcome: Welcome): Promise<ClientState> {
  return joinGroup({ context: mlsContext(me.cs), welcome, keyPackage: own.publicPackage, privateKeys: own.privatePackage })
}

/** The MLS message in a base64 text, or null for one that holds none (the decoder throws on some). */
export function decodeText(text: string | undefined): MlsMessage | null {
  const bytes = text === undefined ? null : fromBase64(text)
  try {
    return bytes && (decode(mlsMessageDecoder, bytes) ?? null)
  } catch {
    return null
  }
}

/** The state with its proof, if it has the name the server tells, so nobody is led into a group of its own unnoticed, and if somebody can go on from it. */
export async function holdNamed(me: Follower, state: ClientState, { number, name }: Taken, run: string): Promise<Held | null> {
  const material = await epochMaterial(state, me.groupId, me.userId, me.cs)
  if (!material || !canGoOn(state)) return null
  const claim = { run, number, proof: await proofOf(state.keySchedule.epochAuthenticator) }
  return await nameOf(claim) === name ? { claim, name, state, leaves: treeLeaves(state), material } : null
}

async function processCommit(me: Follower, held: Held, taken: Taken, knowledge: Knowledge): Promise<{ state: ClientState, content: Content } | null> {
  const commit = decodeText(taken.commit)
  if (commit?.wireformat !== wireformats.mls_public_message) return null
  const context = mlsContext(me.cs)
  const members = treeMembers(held.state)
  let state = held.state
  for (const id of taken.renews ?? []) state = await takeProposal(context, state, knowledge.proposalOf(id) ?? '')
  let content: Content | null = null
  const callback: IncomingMessageCallback = (incoming) => {
    if (incoming.kind !== 'commit' || incoming.senderLeafIndex === undefined || incoming.senderLeafIndex !== members.get(taken.by)) return 'reject'
    content = readContent(incoming.proposals, members)
    return content ? 'accept' : 'reject'
  }
  const processed = await processPublicMessage({ context, state, publicMessage: commit.publicMessage, callback })
  if (!content) return null
  wipeConsumed(processed.consumed)
  return { state: processed.newState, content }
}

/** The state in which a commit may refer to the proposal. One that is no good no commit refers to, and who made it and what it does the content of the commit shows. */
export async function takeProposal(context: MlsContext, state: ClientState, text: string): Promise<ClientState> {
  const message = decodeText(text)
  if (message?.wireformat !== wireformats.mls_public_message || message.publicMessage.content.contentType !== contentTypes.proposal) return state
  return processPublicMessage({ context, state, publicMessage: message.publicMessage }).then(taken => taken.newState, () => state)
}

/** What a commit does, or null when it does something else than let in, remove and renew. */
function readContent(proposals: CommitProposals, members: ReadonlyMap<string, number>): Content | null {
  const idAt = new Map<number | undefined, string>([...members].map(([id, leaf]) => [leaf, id]))
  const content: Content = { adds: new Map(), removes: new Set(), renews: new Set() }
  for (const { proposal, senderLeafIndex } of proposals) {
    if (!isDefaultProposal(proposal)) return null
    if (proposal.proposalType === defaultProposalTypes.add) {
      if (!readAdd(content.adds, proposal.add.keyPackage)) return null
    } else if (proposal.proposalType === defaultProposalTypes.remove) content.removes.add(idAt.get(proposal.remove.removed) ?? '')
    else if (proposal.proposalType === defaultProposalTypes.update) content.renews.add(idAt.get(senderLeafIndex) ?? '')
    else return null
  }
  return content
}

function readAdd(adds: Content['adds'], keyPackage: KeyPackage): boolean {
  const id = credentialIdentity(keyPackage.leafNode.credential)
  const wire = keyPackageWire(keyPackage)
  if (!id || !wire || adds.has(id)) return false
  adds.set(id, { signer: keyPackage.leafNode.signaturePublicKey.join(), wire: toBase64(wire) })
  return true
}

/** The names the server passed on are the content, and nothing in it is what I know better. */
async function isAsNamed(content: Content, { adds = [], removes = [], renews = [] }: Taken, knowledge: Knowledge): Promise<boolean> {
  if (!sameNames(content.adds, adds.map(add => add.user_id)) || !sameNames(content.removes, removes) || !sameNames(content.renews, renews)) return false
  for (const { user_id: id, package_id } of adds) {
    const { signer, wire } = content.adds.get(id) as { signer: string, wire: string }
    if (knowledge.isUsed(signer) || knowledge.packageOf(id) !== wire) return false
    if (await packageIdOf(fromBase64(wire) as Uint8Array) !== package_id) return false
  }
  return removes.every(id => content.adds.has(id) || !knowledge.refusesRemoval(id))
}

function sameNames(content: { size: number, has(id: string): boolean }, names: readonly string[]): boolean {
  return content.size === names.length && names.every(id => content.has(id))
}

/**
 * A new key in the tree is that of a package that waits. A tree holds no key twice, so nobody could let that member in. An
 * honest maker draws its own keys, and leaves out what copies one.
 */
function takesKeys(before: ClientState, after: ClientState, { adds }: Content, knowledge: Knowledge): boolean {
  const waiting = [...knowledge.waitingKeys()].filter(([id]) => !adds.has(id))
  if (waiting.length === 0) return false
  const [old, now] = [treeKeys(before), treeKeys(after)]
  return waiting.some(([, key]) => now.has(key) && !old.has(key))
}

/** Every leaf that stays is the same one, and only the maker's and the renewed ones have a new key. */
function changesOnly(before: ReadonlyMap<string, Leaf>, after: ReadonlyMap<string, Leaf>, { adds, removes, renews }: Content, by: string): boolean {
  const expected = new Set([...before.keys()].filter(id => !removes.has(id)).concat(...adds.keys()))
  return sameNames(after, [...expected]) && [...after].every(([id, leaf]) => {
    const added = adds.get(id)
    if (added) return added.signer === leaf.signer
    const old = before.get(id)
    return old?.signer === leaf.signer && (old.key === leaf.key || id === by || renews.has(id))
  })
}
