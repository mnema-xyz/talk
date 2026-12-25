import { defaultProposalTypes, type ClientState, type KeyPackage, type Proposal } from 'ts-mls'
import { credentialIdentity, treeMembers } from './groupTree'
import { GroupEpoch } from './groupEpoch'
import { vetAdds } from './groupAdds'
import { type AddProposal } from './groupEpochCommit'
import { ADDS_PER_COMMIT } from './groupParams'

/** The commits that change who is in the group: adds, removals of those who left, and the swap of a leaf. */
export abstract class GroupCommits extends GroupEpoch {
  /** Members of my tree that asked to be let in again since the last sync, with the package each asked with (groupSplit.ts). */
  protected readonly askers = new Map<string, KeyPackage>()

  protected async commitAdds(others: readonly string[]): Promise<Uint8Array[]> {
    if (!this.state) return []
    const waiting = this.proposalsFor(others, treeMembers(this.state))
    const proposals = waiting.slice(0, ADDS_PER_COMMIT)
    if (!proposals.length) return []
    // One bad package would fail a whole batch again and again as it stays pending: try each alone, drop the failing.
    const vetted = proposals.length > 1 ? await vetAdds(this.state, this.cs, proposals) : null
    for (const trial of vetted?.trials ?? []) this.wipeRejected(trial)
    if (vetted) this.dropPackages(vetted.dropped)
    const usable = vetted ? vetted.usable : proposals
    if (!usable.length) return []
    const wires = await this.commit(usable)
    // Good alone but not together (two that name the same key, say): each on its own, and none is kept to fail again.
    if (!wires.length && usable.length > 1) for (const proposal of usable) wires.push(...await this.commit([proposal]))
    this.dropPackages(usable)
    return wires.length && waiting.length > proposals.length ? [...wires, ...await this.commitAdds(others)] : wires
  }

  /** Swaps the leaves of those who asked, as many in one commit as fit; when that fails for one bad package, each on its own. */
  protected async commitSwaps(): Promise<Uint8Array[]> {
    const wires: Uint8Array[] = []
    while (this.state && this.askers.size) {
      const members = treeMembers(this.state)
      const some = [...this.askers].slice(0, ADDS_PER_COMMIT)
      for (const [id] of some) this.askers.delete(id)
      const swaps = some.filter(([id]) => members.has(id) && this.room.includes(id))
      if (!swaps.length) continue
      const together = await this.commit(swaps.flatMap(([id, keyPackage]): Proposal[] => [
        { proposalType: defaultProposalTypes.remove, remove: { removed: members.get(id) as number } },
        { proposalType: defaultProposalTypes.add, add: { keyPackage } },
      ]))
      if (together.length) wires.push(...together)
      else for (const [id, keyPackage] of swaps) wires.push(...await this.replaceMember(id, keyPackage))
    }
    return wires
  }

  private dropPackages(proposals: readonly AddProposal[]): void {
    for (const proposal of proposals) {
      const id = credentialIdentity(proposal.add.keyPackage.leafNode.credential)
      if (id && this.pending.get(id) === proposal.add.keyPackage) this.pending.delete(id)
    }
  }

  private proposalsFor(others: readonly string[], members: Map<string, number>): AddProposal[] {
    const wanted = new Set(others)
    const proposals: AddProposal[] = []
    for (const [id, keyPackage] of this.pending) {
      if (!wanted.has(id) || members.has(id)) continue
      proposals.push({ proposalType: defaultProposalTypes.add, add: { keyPackage } })
    }
    return proposals
  }

  protected async commitRemoves(others: readonly string[]): Promise<Uint8Array[]> {
    if (!this.state) return []
    const present = new Set([...others, ...this.awaited])
    present.add(this.userId)
    const proposals: Proposal[] = []
    for (const [id, leaf] of treeMembers(this.state)) {
      if (!present.has(id)) proposals.push({ proposalType: defaultProposalTypes.remove, remove: { removed: leaf } })
    }
    if (!proposals.length) return []
    return this.commit(proposals)
  }

  /** One commit that swaps a member's old leaf for the new package. */
  protected async replaceMember(id: string, keyPackage: KeyPackage): Promise<Uint8Array[]> {
    const state = this.state as ClientState
    const present = new Set([...this.room, ...this.awaited])
    present.add(this.userId)
    present.delete(id)
    const proposals: Proposal[] = []
    for (const [member, leaf] of treeMembers(state)) {
      if (!present.has(member)) proposals.push({ proposalType: defaultProposalTypes.remove, remove: { removed: leaf } })
    }
    proposals.push({ proposalType: defaultProposalTypes.add, add: { keyPackage } })
    return this.commit(proposals)
  }
}
