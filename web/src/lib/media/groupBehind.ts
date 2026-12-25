import type { ClientState, KeyPackage, PublicMessage } from 'ts-mls'
import { clock } from './clock'
import { OFFER_WAIT_MS, type MediaStep } from './groupParams'
import { treeMembers } from './groupTree'
import { GroupSplit } from './groupSplit'
import { unusableLeaves } from './groupUsable'

/**
 * The commit is the committer's, it verified against my tree, and the rules
 * refused it, the first rule it breaks being an add of a key package that the
 * relay never delivered to me. Others were given that package, so they may have taken the commit and
 * be one epoch ahead. I wait one offer wait for the package (the relay may
 * have it on its way: the commit is then taken as it stands) and start over if
 * the commit is still refused for that reason. See SECURITY.md, "A commit that
 * adds a package I never saw".
 */
interface Held {
  state: ClientState
  from: string
  message: PublicMessage
  timer: ReturnType<typeof setTimeout> | null
  due: boolean
}

export abstract class GroupBehind extends GroupSplit {
  /** The first violation the rules found in the commit in hand is an add of a package never relayed to this member. */
  private unseenAdd = false
  private held: Held | null = null

  protected abstract receivePublic(from: string, publicMessage: PublicMessage, members: Map<string, number> | null): Promise<MediaStep>

  protected override wasRelayed(id: string, keyPackage: KeyPackage): boolean {
    const seen = super.wasRelayed(id, keyPackage)
    if (!seen) this.unseenAdd = true
    return seen
  }

  /** The signs of life that count when `state` changes: a member whose leaf cannot be used is taken out in spite of them. */
  protected aliveIn(state: ClientState): ReadonlyMap<string, number> {
    const members = treeMembers(state)
    const unusable = unusableLeaves(state)
    return new Map([...this.alive].filter(([id]) => !unusable.has(members.get(id) as number)))
  }

  /** `from` renewed its leaf with one that cannot be used, and I am the committer. */
  protected mustReplace(renewed: ClientState, from: string): boolean {
    return this.canCommit(this.room) && unusableLeaves(renewed).has(treeMembers(renewed).get(from) as number)
  }

  /** The others took that renewal. A commit of mine for the same epoch takes its place with all of them (see conflictNow in group.ts). `states` lead nowhere. */
  protected async replaceUpdate(from: string, ...states: ClientState[]): Promise<MediaStep> {
    this.updates.set(from, clock.now())
    for (const state of states) this.wipeRejected(state)
    return this.step(await this.commit([]))
  }

  /** A commit is about to be vetted: what the last one left says nothing about it. */
  protected clearUnseen() {
    this.unseenAdd = false
  }

  /** The rules refused `message`, a commit of this member's epoch. Starts over if that is the sign of being behind. */
  protected async refused(from: string, message: PublicMessage): Promise<MediaStep> {
    if (!this.unseenAdd || !this.state) return this.step()
    this.unseenAdd = false
    const held = this.held
    if (!held || held.state !== this.state) return this.hold(from, message, this.state)
    // Still the same commit after the wait, or another one in the same epoch: either way nothing was taken since.
    if (!held.due) return this.step()
    // The reset limit holds me back (a start-over a moment ago): ask again when it lets go.
    const wait = this.resets.waitMs('self')
    if (wait > 0) return this.arm(held, wait + 50)
    this.release()
    return this.recoverNow()
  }

  override close(): Promise<void> {
    this.release()
    return super.close()
  }

  private release() {
    if (this.held?.timer) clearTimeout(this.held.timer)
    this.held = null
  }

  private hold(from: string, message: PublicMessage, state: ClientState): MediaStep {
    this.release()
    return this.arm({ state, from, message, timer: null, due: false }, OFFER_WAIT_MS)
  }

  private arm(held: Held, ms: number): MediaStep {
    held.due = false
    held.timer = setTimeout(() => {
      void this.enqueue(async () => (this.closed ? null : this.retry(held))).then(step => step && this.stepListener(step))
    }, ms)
    this.held = held
    return this.step()
  }

  /** The wait is over: take the commit again, now with whatever came meanwhile. It is refused again for the same reason, or taken. */
  private async retry(held: Held): Promise<MediaStep | null> {
    if (this.held !== held) return null
    if (this.state !== held.state) {
      this.release()
      return null
    }
    held.due = true
    const step = await this.receivePublic(held.from, held.message, treeMembers(held.state))
    if (this.held === held && held.due) this.release()
    return step
  }
}
