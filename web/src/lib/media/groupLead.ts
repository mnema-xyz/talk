import {
  createCommit, createGroup, createUpdateProposal, defaultProposalTypes, encode, mlsMessageEncoder,
  type ClientState, type Credential, type MlsMessage, type Proposal,
} from 'ts-mls'
import { holdNamed, takeProposal, wipe, type Follower, type Held } from './groupFollow'
import { packageIdOf, proofOf } from './groupNames'
import { mlsContext, newKeyPackage, treeMembers, wipeConsumed } from './groupTree'
import type { Seat } from './groupSeats'
import { canGoOn } from './groupUsable'
import { Turns, type Scene, type Work } from './groupWork'
import { mediaTiming } from './lifetime'
import { fromBase64, toBase64, type Add, type PageMessage, type ServerBodies } from './lineMessages'

// A member's part in changing the media group (doc/talk-lead.md): it makes the
// commits that are its turn, one at a time, and proposes the renewal of its own
// key while somebody else leads. groupWork.ts says what is to be done.

/** What the server takes of a commit and of a welcome, before base64. */
const COMMIT_MAX_BYTES = 24 * 1024
const WELCOME_MAX_BYTES = 64 * 1024
/** The server answers every commit. If it does not in this time, the connection is no good. */
export const ANSWER_MS = 10_000

type CommitBody = Extract<PageMessage, { type: 'media_commit' }>['body']

/** A commit made from the state `base`, or the founding of a group. */
interface Made {
  base: Held | null
  body: CommitBody
  state: ClientState
  /** Secrets of the states before, to forget once it is taken. */
  consumed: Uint8Array[]
}

export class GroupLead {
  private readonly turns = new Turns()
  /** On its way to the server. The next one waits for the answer. */
  private sent: Made & { work: Work, at: number } | null = null
  /** What I proposed in the state `number`. A commit on its way may use it until that state ends. */
  private renewal: { number: number, text: string, key: Uint8Array, isSent: boolean } | null = null
  /** Not the same for all, so that a Talk does not renew all its keys at once. */
  private readonly renewAfter: number

  constructor(private readonly me: Follower, private readonly credential: Credential) {
    const { rotateMs, rotateJitterMs } = mediaTiming()
    this.renewAfter = rotateMs + (Math.random() * 2 - 1) * rotateJitterMs
  }

  /** When to look again if nothing happens before. */
  get wakeAt(): number | null {
    return this.sent ? this.sent.at + ANSWER_MS : this.turns.wakeAt
  }

  get isWaiting(): boolean {
    return this.sent !== null
  }

  isUnanswered(now: number): boolean {
    return this.sent !== null && now >= this.sent.at + ANSWER_MS
  }

  /** What I have to say now, if anything. */
  async act(scene: Omit<Scene, 'me' | 'renews'>): Promise<PageMessage | null> {
    if (this.sent) return null
    const { held, leads, clock, now } = scene
    const renews = held !== null && clock.ownKeyAge() >= this.renewAfter
    const work = this.turns.next({ ...scene, me: this.me.userId, renews })
    if (!work) return renews && !leads ? this.propose(held) : null
    const made = await this.make(held, work)
    if (!made) {
      const [bad] = work.adds.keys()
      if (bad === undefined) this.turns.refused(work, now, false)
      else (scene.seats.all.get(bad) as Seat).noGood = true
      // Without this I look for other work, and for the time when there will be some.
      return this.act(scene)
    }
    this.sent = { ...made, work, at: now }
    return { type: 'media_commit', body: made.body }
  }

  /** The server took a commit of mine: the state it led to, and whether I removed somebody. Null when I do not have that state. */
  async taken(taken: ServerBodies['media_commit'], held: Held | null, run: string): Promise<{ next: Held, removes: boolean } | null> {
    const { sent } = this
    const next = sent && sent.base === held ? await holdNamed(this.me, sent.state, taken, run) : null
    if (!sent || !next) {
      this.dropCommit()
      return null
    }
    this.sent = null
    wipeConsumed(sent.consumed)
    // What the server says about it now is not worth more than what I put in.
    return { next, removes: sent.body.removes !== undefined }
  }

  /** The server did not take my commit. True when that is because I may not go on in my state, although it is the current one. */
  refused({ next, reason, number }: ServerBodies['media_refused'], now: number): boolean {
    const { sent } = this
    if (sent?.body.next !== next) return false
    this.turns.refused(sent.work, now, reason === 'still_here')
    this.dropCommit()
    return reason === 'not_current' && sent.base?.claim.number === number
  }

  /** The connection is gone. What became of my commit I learn from the room: if it was taken, I ask to be let in. */
  lost() {
    this.dropCommit()
    if (this.renewal) this.renewal.isSent = false
  }

  /** I left the state I was in. A commit that founds a group starts from none, and I still wait for the answer to it. */
  left() {
    if (this.sent?.base) this.dropCommit()
    this.forgetRenewal()
  }

  /** The state ended for which I proposed one. */
  forgetRenewal() {
    if (this.renewal) wipeConsumed([this.renewal.key])
    this.renewal = null
  }

  /** My state as a commit finds it that renews my key as I proposed. */
  renewed(state: ClientState): ClientState {
    if (!this.renewal) return state
    const { privatePath } = state
    const privateKeys = { ...privatePath.privateKeys, [privatePath.leafIndex * 2]: this.renewal.key }
    this.renewal = null
    return { ...state, privatePath: { ...privatePath, privateKeys } }
  }

  private dropCommit() {
    if (this.sent) wipe(this.sent.state, this.sent.base?.state)
    this.sent = null
  }

  private async propose({ state, claim: { number } }: Held): Promise<PageMessage | null> {
    if (this.renewal?.number !== number) {
      const { message, newLeafKeypair } = await createUpdateProposal({ context: mlsContext(this.me.cs), state, wireAsPublicMessage: true })
      this.renewal = { number, text: toBase64(encoded(message)), key: newLeafKeypair.hpkePrivateKey, isSent: false }
    }
    if (this.renewal.isSent) return null
    this.renewal.isSent = true
    return { type: 'media_propose', body: { number, proposal: this.renewal.text } }
  }

  /**
   * Does as much of the work as goes into one commit. When a hostile member handed in something that cannot be used, or it
   * all is too large, it does less. If a single package is left in the end, that one is no good.
   */
  private async make(base: Held | null, work: Work): Promise<Made | null> {
    for (;;) {
      const made = await this.tryToMake(base, work).catch(() => null)
      if (made || (work.renews.size === 0 && work.adds.size <= 1)) return made
      if (work.renews.size > 0) work.renews.clear()
      else for (const id of [...work.adds.keys()].slice(work.adds.size >> 1)) work.adds.delete(id)
    }
  }

  private async tryToMake(base: Held | null, work: Work): Promise<Made | null> {
    const context = mlsContext(this.me.cs)
    const { state, renews } = base ? await this.withRenewals(base, work) : { state: await this.found(), renews: [] }
    const removes = [...work.outs, ...[...work.adds.keys()].filter(id => base?.leaves.has(id))]
    const adds = await Promise.all([...work.adds].map(async ([id, { text }]): Promise<Add> => ({ user_id: id, package_id: await packageIdOf(fromBase64(text) as Uint8Array) })))
    const names = { ...(adds.length && { adds }), ...(removes.length && { removes }), ...(renews.length && { renews }) }
    const finish = async (next: ClientState, wires: { commit?: string, welcome?: string }, consumed: Uint8Array[]) => ({
      base, state: next, consumed, body: { base: base?.claim ?? null, next: await proofOf(next.keySchedule.epochAuthenticator), ...wires, ...names },
    })
    if (Object.keys(names).length === 0) {
      // A group of one has nobody to tell.
      if (!base) return finish(state, {}, [])
      if (!work.own) return null
    }
    const leaves = treeMembers(state)
    const extraProposals: Proposal[] = [
      ...removes.map(id => ({ proposalType: defaultProposalTypes.remove, remove: { removed: leaves.get(id) as number } })),
      ...[...work.adds.values()].map(({ keyPackage }) => ({ proposalType: defaultProposalTypes.add, add: { keyPackage } })),
    ]
    const { newState, commit, welcome, consumed } = await createCommit({ context, state, extraProposals, wireAsPublicMessage: true, ratchetTreeExtension: true })
    // Whoever founds a group tells nobody of the state before.
    if (!base) wipe(state, newState)
    const wires = { commit: base ? encoded(commit) : undefined, welcome: welcome && encoded(welcome) }
    if ((wires.commit?.byteLength ?? 0) > COMMIT_MAX_BYTES || (wires.welcome?.byteLength ?? 0) > WELCOME_MAX_BYTES || !canGoOn(newState)) {
      wipe(newState, base?.state)
      return null
    }
    return finish(newState, { ...(wires.commit && { commit: toBase64(wires.commit) }), ...(wires.welcome && { welcome: toBase64(wires.welcome) }) }, consumed)
  }

  /** The state in which a commit takes up the proposed renewals, and whose they are. One with a wrong signature is left out. */
  private async withRenewals({ state }: Held, work: Work): Promise<{ state: ClientState, renews: string[] }> {
    const renews: string[] = []
    for (const [id, text] of work.renews) {
      const next = await takeProposal(mlsContext(this.me.cs), state, text)
      if (next !== state) renews.push(id)
      state = next
    }
    return { state, renews }
  }

  private async found(): Promise<ClientState> {
    const own = await newKeyPackage(this.credential, this.me.cs)
    const state = await createGroup({ context: mlsContext(this.me.cs), groupId: this.me.groupId, keyPackage: own.publicPackage, privateKeyPackage: own.privatePackage })
    wipeConsumed([own.privatePackage.initPrivateKey])
    return state
  }
}

function encoded(message: MlsMessage): Uint8Array {
  return encode(mlsMessageEncoder, message)
}
