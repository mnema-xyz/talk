import { contentTypes, senderTypes, wireformats, type ClientState, type MlsMessage, type PublicMessage } from 'ts-mls'
import { clock } from './clock'
import { ANSWER_MS, FOLLOW_MS, OTHER_STATE_MS, RESTLESS_MS, SETTLED_MS, SPLIT_BASE_MS, SPLIT_MAX_MS, type MediaStep, type OwnPackage } from './groupParams'
import { sameBytes, treeLeafSigner, treeMembers } from './groupTree'
import { GroupMerge } from './groupMerge'

/** A listed member's page as far as I saw it: the key of its newest package, when it and the two pages before it came, and whether it has sent a commit or a welcome since. */
interface Page { signer: Uint8Array | null, loads: number[], shown: boolean }

/** When I may ask again, how long the wait after that is, and when I last asked. */
interface Wait { at: number, wait: number, last: number }
const NO_WAIT: Wait = { at: -Infinity, wait: 0, last: -Infinity }

/**
 * How a Talk comes together again that split although every member's tree holds
 * the room's lowest id: it reloaded and its leaf was never replaced, or one part
 * went on while the connection of the other was gone. Everyone belongs in the
 * group of the lowest id, and three things say that it is not mine:
 * - its frames keep arriving and none opens (the call sees that, callEngine.ts);
 * - it came back under a new key a while ago, and my tree still has the leaf it
 *   had before, which the next in line replaces at once in a group that is whole;
 * - it sends a commit for an epoch that my group has left.
 *
 * None of them is proof: anyone can send frames nobody can open, and the server
 * says who sent a package or a commit. So I leave nothing for them. I ask that id
 * to let me in, stay in my group, and move when its welcome is here. An id that
 * never answers takes nobody out of a group. What could still pull members apart
 * is an id that lets them in and is gone again, or lets in only some of them. So
 * I ask no page that has not shown a group or that keeps reloading, and the
 * members of a group ask, and move, at the same moment.
 */
export abstract class GroupSplit extends GroupMerge {
  private readonly pages = new Map<string, Page>()
  /** Members in my tree that sent a package under a new signature key (they came back): the key of the leaf my tree held then, and since when it waits to be replaced. */
  private readonly returned = new Map<string, { leaf: Uint8Array, at: number }>()
  /** The lowest id, once I asked it to let me into its group, when that was, and the package I asked with. */
  private asked: { id: string, own: OwnPackage, at: number } | null = null
  /** For the page of the lowest id I know: a new page starts anew, for all members of my group at the same moment. Nothing else shortens it. */
  private askWait = NO_WAIT
  /** The same for showing my own group. */
  private showWait = NO_WAIT
  /** The confirmation tags of the last epochs I was in, each of which the commit that led to it carries: how I know a commit of my own group, be it late or repeated. */
  private tags: Uint8Array[] = []
  /** The call has frames of the lowest id that do not open (callEngine.ts), be it only since a moment ago. */
  private unheard = false
  /** When a member of my group last asked the lowest id. */
  private questionAt = -Infinity

  protected override noteGroupSign(from: string, message: MlsMessage, members: Map<string, number> | null) {
    super.noteGroupSign(from, message, members)
    const page = this.pages.get(from) ?? { signer: null, loads: [], shown: false }
    this.pages.set(from, page)
    if (message.wireformat !== wireformats.mls_key_package) {
      page.shown = true
      return
    }
    const signer = message.keyPackage.leafNode.signaturePublicKey
    if (page.signer && sameBytes(page.signer, signer)) return
    page.signer = new Uint8Array(signer)
    page.loads = [...page.loads, clock.now()].slice(-3)
    page.shown = false
    // The page I asked is gone. What its successor sends is no answer: it may have heard only some of those who asked.
    if (this.asked?.id === from) this.asked = null
    if (from === this.lead()) this.askWait = NO_WAIT
  }

  /**
   * Whether `id` has a group to let me into. A page that has only just loaded has
   * none, and one that keeps reloading would take whoever follows it out of the
   * group the others share, each time anew. So it must have shown one since it
   * loaded, by a commit or a welcome; the third page within RESTLESS_MS, and one
   * that shows nothing, must have stayed for SETTLED_MS.
   */
  private hasSettled(id: string): boolean {
    const page = this.pages.get(id)
    const loaded = page?.loads.at(-1)
    if (!page || loaded === undefined) return true
    const now = clock.now()
    if (now - loaded >= SETTLED_MS) return true
    const restless = page.loads.length === 3 && now - (page.loads[0] as number) < RESTLESS_MS
    return !restless && page.shown
  }

  protected override async tickNow(): Promise<MediaStep> {
    const step = await super.tickNow()
    for (const id of [...this.pages.keys()]) if (!this.hinted.has(id)) this.pages.delete(id)
    const lead = this.lead()
    const since = lead !== null && this.hasLeftLeaf(lead) ? this.returned.get(lead)?.at : undefined
    if (since === undefined || clock.now() - since < OTHER_STATE_MS) return step
    const question = await this.askLead()
    return question ? { ...step, wires: [...step.wires, question] } : step
  }

  /** `from`, a member in my tree, sent a package under a new signature key: it came back, and nobody holds its leaf here any more until it is replaced. */
  protected noteReturn(from: string, leaf: Uint8Array) {
    const known = this.returned.get(from)
    if (!known || !sameBytes(known.leaf, leaf)) this.returned.set(from, { leaf: new Uint8Array(leaf), at: clock.now() })
  }

  /** `id` came back under a new key, and my tree still has the leaf it had before. */
  private hasLeftLeaf(id: string): boolean {
    const back = this.returned.get(id)
    const leaf = this.state && back ? treeLeafSigner(this.state, id) : null
    return leaf !== null && back !== undefined && sameBytes(leaf, back.leaf)
  }

  /** The wait after one more question or show at `now`, or null while the last one runs. Who follows another only waits the shortest one. */
  private nextWait({ at, wait, last }: Wait, following = false): Wait | null {
    const now = clock.now()
    if (now < (following ? last + SPLIT_BASE_MS : at)) return null
    const next = now > at + SPLIT_MAX_MS ? SPLIT_BASE_MS : Math.min(wait * 2, SPLIT_MAX_MS)
    return { at: now + next, wait: next, last: now }
  }

  /**
   * My key package for the room's lowest id. It is new each time and signed with
   * the key of my leaf, so nobody else in my group takes it for a reload.
   */
  private async askLead(following = false): Promise<Uint8Array | null> {
    const id = this.lead()
    if (!this.state || id === null || !this.hasSettled(id)) return null
    const wait = this.nextWait(this.askWait, following)
    if (!wait) return null
    this.askWait = wait
    await this.renewOwn()
    this.asked = { id, own: this.own, at: clock.now() }
    return this.hello()
  }

  protected override wasOffered(own: OwnPackage): boolean {
    return this.asked?.own === own || super.wasOffered(own)
  }

  /**
   * The call hears that the Talk has split. I ask the lowest id to let me in, or,
   * if that is me, show that I hold a group: with a commit that holds nothing,
   * like a rotation. Every member of another group takes it for the sign that I do.
   * `following`: a member of my group has just asked (see hearsNot).
   */
  apart(following = false): Promise<MediaStep> {
    return this.enqueue(async () => {
      if (this.closed) return this.step()
      return this.lead() === null ? this.step(await this.showGroup()) : this.question(following)
    })
  }

  protected async question(following = false): Promise<MediaStep> {
    const wire = await this.askLead(following)
    return this.step(wire ? [wire] : [])
  }

  private async showGroup(): Promise<Uint8Array[]> {
    // A group of one speaks for itself (see aloneTick).
    if (!this.state || treeMembers(this.state).size === 1 || !this.canCommit(this.room)) return []
    const wait = this.nextWait(this.showWait)
    if (!wait) return []
    this.showWait = wait
    return this.commit([])
  }

  /**
   * A member of my group asks the lowest id to let it in: its package is signed
   * with the key of its leaf. If I have a sign of my own that this id is not in my
   * group either, I ask at once as well: we move together, or whoever went first
   * would be apart from the rest until they follow.
   */
  protected async followQuestion(): Promise<MediaStep> {
    this.questionAt = clock.now()
    const lead = this.lead()
    return lead !== null && (this.unheard || this.hasLeftLeaf(lead)) ? this.question(true) : this.step()
  }

  /**
   * The call tells, once a second, whether frames of the lowest id arrive that do
   * not open, before it is sure what that means. True when a member of my group
   * asked a moment ago: then this is the sign I lacked to ask with it.
   */
  hearsNot(unheard: boolean): boolean {
    this.unheard = unheard
    return unheard && clock.now() - this.questionAt <= FOLLOW_MS
  }

  /**
   * A commit of the lowest id, which my tree holds, for an epoch my group has left,
   * and not one that led to an epoch of mine: that id commits in another group.
   * Everyone in mine sees it at the same moment, so we ask, and move, together.
   */
  protected isElsewhereCommit(from: string, { content, auth }: PublicMessage, mine: ClientState): boolean {
    if (content.contentType !== contentTypes.commit || content.sender.senderType !== senderTypes.member) return false
    if (!sameBytes(content.groupId, this.groupId) || content.epoch >= mine.groupContext.epoch) return false
    const tag = 'confirmationTag' in auth ? auth.confirmationTag : null
    return from === this.lead() && treeMembers(mine).has(from) && tag !== null && !this.tags.some(known => sameBytes(known, tag))
  }

  protected override startEpoch(state: ClientState) {
    super.startEpoch(state)
    this.tags = [...this.tags, new Uint8Array(state.confirmationTag)].slice(-8)
  }

  /** `from` is the lowest id I asked a moment ago, it still is the lowest, and I hold the package I asked with: its welcome is the answer. */
  protected answersMe(from: string): boolean {
    return this.awaitsAnswer() && this.asked?.id === from && this.lead() === from
  }

  protected override awaitsAnswer(): boolean {
    return this.asked !== null && this.asked.own === this.own && clock.now() - this.asked.at <= ANSWER_MS
  }

  protected override discard() {
    super.discard()
    this.returned.clear()
    this.asked = null
  }
}
