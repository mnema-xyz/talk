import { contentTypes, senderTypes, wireformats, type ClientState, type MlsMessage, type PublicMessage } from 'ts-mls'
import { clock } from './clock'
import { ANSWER_MS, ANSWER_PER_MEMBER_MS, CONFIRM_MS, FOUND_WAIT_MS, OTHER_STATE_MS, OUTCOME_MS, RESTLESS_MS, SETTLED_MS, SPLIT_BASE_MS, SPLIT_MAX_MS, TURN_MS, type MediaStep, type OwnPackage } from './groupParams'
import { sameBytes, treeLeafSigner, treeMembers } from './groupTree'
import { GroupMerge } from './groupMerge'

/** When I may ask again, and how long the wait after that is. */
interface Wait { at: number, wait: number }
const NO_WAIT: Wait = { at: -Infinity, wait: 0 }

/**
 * A listed member's page as far as I know it: its signature key, when it came (null when it was there before me), whether
 * it has sent a commit or a welcome since, when I may ask it (again) to let me in, and when it and the two before it took
 * the place of a key in the tree of my group. All members of the group see such a change alike. What only I know must not
 * count, or some would follow a page and the others not: whether I met that member before it was away, for one.
 */
interface Page { signer: Uint8Array | null, loadedAt: number | null, shown: boolean, wait: Wait, changes: number[] }
const unknownPage = (): Page => ({ signer: null, loadedAt: null, shown: false, wait: NO_WAIT, changes: [] })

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
 * I ask no page that has not shown a group or that keeps reloading. And one member
 * asks first, while the others wait for what comes of it: a commit of that id that
 * verifies against my tree says that it is in my group and its frames are junk, and
 * nobody else asks. One that does not says that it is elsewhere, and everyone sees
 * it at the same moment, asks, and moves.
 */
export abstract class GroupSplit extends GroupMerge {
  private readonly pages = new Map<string, Page>()
  /** Members in my tree that sent a package under a new signature key (they came back): the key of the leaf my tree held then, and since when it waits to be replaced. */
  private readonly returned = new Map<string, { leaf: Uint8Array, at: number }>()
  /** The lowest id, once I asked it to let me into its group, when that was, and the package I asked with. */
  private asked: { id: string, own: OwnPackage, at: number } | null = null
  /** When I may show my own group again. */
  private showWait = NO_WAIT
  /** The confirmation tags of the last epochs I was in, each of which the commit that led to it carries: how I know a commit of my own group, be it late or repeated. */
  private tags: Uint8Array[] = []
  /** The epoch in which I came in when I last had no group. A move from one group into another leaves it: set anew then, a split took longer to heal. */
  private enteredAt: bigint | null = null
  /** The call has frames of the lowest id that do not open (callEngine.ts), be it only since a moment ago. */
  private unheard = false
  /** When the lowest id, which my tree does not hold, answered another member of my group with a commit, while I could still open its frames. */
  private unconfirmedAt = -Infinity
  /** When another member of my group last asked the lowest id. */
  private questionAt = -Infinity
  /** When the lowest id last proved that it is in my group: a commit of its verified against my tree, or I came in with its welcome. */
  private leadHereAt = -Infinity

  protected override noteGroupSign(from: string, message: MlsMessage, members: Map<string, number> | null) {
    super.noteGroupSign(from, message, members)
    const page = this.pageOf(from)
    if (message.wireformat !== wireformats.mls_key_package) {
      page.shown = true
      return
    }
    const signer = message.keyPackage.leafNode.signaturePublicKey
    if (page.signer && sameBytes(page.signer, signer)) {
      // Said again after the time in which a page that is alone founds a group: it holds one, of itself (see aloneTick). Whoever waits to be let in offers a new package each time.
      if (page.loadedAt !== null && clock.now() - page.loadedAt >= FOUND_WAIT_MS) page.shown = true
      return
    }
    page.loadedAt = clock.now()
    if (members?.has(from)) page.changes = [...page.changes, page.loadedAt].slice(-3)
    page.signer = new Uint8Array(signer)
    page.shown = false
    // For all members of my group at the same moment. Nothing else shortens the wait.
    page.wait = NO_WAIT
    // The page I asked is gone. What its successor sends is no answer: it may have heard only some of those who asked.
    if (this.asked?.id === from) this.asked = null
    if (from === this.lead()) this.leadHereAt = -Infinity
  }

  private pageOf(id: string): Page {
    const page = this.pages.get(id) ?? unknownPage()
    this.pages.set(id, page)
    return page
  }

  /**
   * Whether `id` has a group to let me into. A page that has only just loaded has
   * none, and one that keeps reloading would take whoever follows it out of the
   * group the others share, each time anew. So it must have shown one since it
   * loaded, by a commit or a welcome, or by saying again that it is here; after the
   * third change within RESTLESS_MS, and when it shows nothing, it must have stayed
   * for SETTLED_MS.
   */
  private hasSettled(id: string): boolean {
    const page = this.pages.get(id)
    if (!page || page.loadedAt === null) return true
    const now = clock.now()
    if (now - page.loadedAt >= SETTLED_MS) return true
    const restless = page.changes.length === 3 && now - (page.changes[0] as number) < RESTLESS_MS
    return !restless && page.shown
  }

  protected override async tickNow(): Promise<MediaStep> {
    const step = await super.tickNow()
    const lead = this.lead()
    const since = lead !== null && this.hasLeftLeaf(lead) ? this.returned.get(lead)?.at : undefined
    if (since === undefined || !this.isDue(since + OTHER_STATE_MS)) return step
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

  /** The wait after one more question or show, or null while the last one runs. */
  private nextWait({ at, wait }: Wait): Wait | null {
    const now = clock.now()
    if (now < at) return null
    const next = now > at + SPLIT_MAX_MS ? SPLIT_BASE_MS : Math.min(wait * 2, SPLIT_MAX_MS)
    return { at: now + next, wait: next }
  }

  /**
   * My key package for the room's lowest id. It is new each time and signed with
   * the key of my leaf, so nobody else in my group takes it for a reload.
   */
  private async askLead(): Promise<Uint8Array | null> {
    const id = this.lead()
    if (!this.state || id === null || !this.hasSettled(id)) return null
    const page = this.pageOf(id)
    const wait = this.nextWait(page.wait)
    if (!wait) return null
    page.wait = wait
    await this.renewOwn()
    this.asked = { id, own: this.own, at: clock.now() }
    return this.hello()
  }

  /** Another member of my group has asked, and what comes of it is not known yet. */
  private outcomeOpen(): boolean {
    return clock.now() - this.questionAt < OUTCOME_MS
  }

  /**
   * Whether I am the one to ask because the frames of `lead` have not opened since
   * `since`. Not when it proved after that to be in my group: then its frames are
   * junk, however long they go on. Otherwise the members of my group take turns, by
   * id, a moment apart, so that one asks and not all of a large Talk; whoever is
   * hostile, or runs a version that does not ask, only loses its turn.
   */
  private isMyTurn(lead: string, since: number): boolean {
    if (!this.state || (this.leadHereAt >= since && clock.now() - this.leadHereAt < SPLIT_MAX_MS)) return false
    const line = [...treeMembers(this.state).keys()].filter(id => id === this.userId || (id !== lead && this.room.includes(id))).sort()
    return this.isDue(since + OTHER_STATE_MS + line.indexOf(this.userId) * TURN_MS)
  }

  /** `turn` has come, and no question of another is open. Those hold me up for a moment only: a member that asks all the time must not keep the others from it. */
  private isDue(turn: number): boolean {
    const now = clock.now()
    return now >= turn && (!this.outcomeOpen() || now >= turn + 3 * OUTCOME_MS)
  }

  protected override wasOffered(own: OwnPackage): boolean {
    return this.asked?.own === own || super.wasOffered(own)
  }

  /**
   * The call hears that the Talk has split: the frames that count (callEngine.ts)
   * have not opened since `since`. I ask the lowest id to let me in when it is my
   * turn, or, if that is me, show that I hold a group: with a commit that holds
   * nothing, like a rotation. Every member of another group takes it for the sign
   * that I do.
   */
  apart(since: number): Promise<MediaStep> {
    return this.enqueue(async () => {
      if (this.closed) return this.step()
      const lead = this.lead()
      if (lead === null) return this.step(await this.showGroup())
      return this.isMyTurn(lead, since) ? this.question() : this.step()
    })
  }

  protected async question(): Promise<MediaStep> {
    const wire = await this.askLead()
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

  /** A member of my group asks the lowest id to let it in: its package is signed with the key of its leaf. I wait for what comes of it. */
  protected noteQuestion(): MediaStep {
    this.questionAt = clock.now()
    return this.step()
  }

  /**
   * The call tells, once a second, whether frames of the lowest id arrive that do
   * not open, before it is sure what that means. True when this was all I lacked to
   * know that a commit of a moment ago came from another group.
   */
  hearsNot(unheard: boolean): boolean {
    this.unheard = unheard
    return unheard && clock.now() - this.unconfirmedAt <= CONFIRM_MS
  }

  /** The call confirms such a commit: I ask with the others. */
  confirmed(): Promise<MediaStep> {
    return this.enqueue(async () => {
      this.unconfirmedAt = -Infinity
      return this.closed ? this.step() : this.question()
    })
  }

  /** `from` is in my group, as only a member of it can prove. */
  protected noteHere(from: string) {
    if (from === this.lead()) this.leadHereAt = clock.now()
  }

  /**
   * A commit of the lowest id for an epoch my group has left, and not one that led
   * to an epoch of mine: that id commits in another group. When my tree does not
   * hold that id at all, any commit of it is one, but it takes a member that has
   * asked, and frames that I cannot open either: the word of that id alone is
   * judged by mergeOffer.
   */
  protected isElsewhereCommit(from: string, { content, auth }: PublicMessage, mine: ClientState): boolean {
    if (content.contentType !== contentTypes.commit || content.sender.senderType !== senderTypes.member) return false
    if (!sameBytes(content.groupId, this.groupId) || from !== this.lead()) return false
    if (!treeMembers(mine).has(from)) {
      if (this.outcomeOpen() && !this.unheard) this.unconfirmedAt = clock.now()
      return this.outcomeOpen() && this.unheard
    }
    // Of an epoch before I came in I cannot say whether it was one of this group: that takes a new page of that id besides, or a
    // question just now by one who has been here longer and can. Its answer is for all of us, or that one would move alone.
    if (this.enteredAt === null || (content.epoch < this.enteredAt && !this.hasLeftLeaf(from) && !this.outcomeOpen())) return false
    const tag = 'confirmationTag' in auth ? auth.confirmationTag : null
    return content.epoch < mine.groupContext.epoch && tag !== null && !this.tags.some(known => sameBytes(known, tag))
  }

  /** A commit of `from` does not verify against my tree. From the lowest id, for the very epoch I am in, that is one of another group with the same number. */
  protected async strangeCommit(from: string, { content }: PublicMessage, mine: ClientState): Promise<MediaStep> {
    const foreign = from === this.lead() && content.epoch === mine.groupContext.epoch && treeMembers(mine).has(from)
    return foreign ? this.question() : this.step()
  }

  /**
   * A commit of `from` is ahead of me. When I have asked that id, or another of my
   * group has just done so, it is the group that lets us in, and I keep mine until
   * its welcome is here; otherwise I missed a commit and start over.
   */
  protected async commitAhead(from: string): Promise<MediaStep> {
    if (this.answersMe(from)) return this.step()
    const question = from === this.lead() && this.outcomeOpen() ? await this.question() : null
    return question?.wires.length ? question : this.recoverNow()
  }

  protected override startEpoch(state: ClientState) {
    super.startEpoch(state)
    this.enteredAt ??= state.groupContext.epoch
    const members = treeMembers(state)
    for (const id of members.keys()) this.pageOf(id).signer ??= treeLeafSigner(state, id)
    // Out of the tree, and so anew for everyone with this commit, whoever comes back.
    for (const [id, page] of this.pages) if (!members.has(id)) page.changes = []
    this.tags = [...this.tags, new Uint8Array(state.confirmationTag)].slice(-8)
  }

  /** `from` is the lowest id I asked a moment ago, it still is the lowest, and I hold the package I asked with: its welcome is the answer. */
  protected answersMe(from: string): boolean {
    return this.awaitsAnswer() && this.asked?.id === from && this.lead() === from
  }

  protected override awaitsAnswer(): boolean {
    // In a large Talk it takes a while until everyone has been answered.
    return this.asked !== null && this.asked.own === this.own && clock.now() - this.asked.at <= ANSWER_MS + this.room.length * ANSWER_PER_MEMBER_MS
  }

  protected override discard() {
    super.discard()
    this.returned.clear()
    this.asked = null
    this.leadHereAt = -Infinity
    this.enteredAt = null
    this.askers.clear()
  }
}
