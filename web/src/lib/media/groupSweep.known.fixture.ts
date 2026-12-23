// The failure budget of the deep sweeps of the server powers (seeds 1..200) and of the clocks per member (seeds
// 1..120): the seeds that break an invariant under each power or clock plan, per relay, measured on 2026-11-12 on the
// tree that ships: origin/main 3.0.9 with this harness, the fix of H-L2-04 and the fix of H-L2-05 and H-L9-02 (pacer
// and back-offs on the monotonic clock).
// Like groupSim.known.fixture.ts a listed seed that passes turns the sweep red until it leaves the list, and a new
// failing seed turns it red until it is explained. A list grows only with a written reason next to the seed; one has
// so far: liar/hostile 102, a slow tail observed on this tree, and, after the move to ts-mls 2.0.0 (#982), clocks
// all/honest 1 and the hostile replay plans on seed 160 (all of which left the lists again, see there).
// The move to ts-mls 2.0.0 changed the number of awaits inside the library, so every seeded run takes another
// path from its first events on (the trace of seed 160 has 17.6k lines against 17.2k, and epoch 20 at 181 s
// against 11 s). Seeds on the edge of a limit fell to the other side: the budgets lost liar/hostile 102 and the
// clocks seed 5 (they pass now, and left the lists), and gained the two below. None of the 400 seeds of the main
// sweep, nor any other sweep, changed.
export const KNOWN_POWERS: Readonly<Record<string, readonly number[]>> = {
  'liar/honest': [],
  // 102 (a slow tail, 284 s of 240 s, measured on 3.0.9) agrees in 104 s since ts-mls 2.0.0 and left the list.
  'liar/hostile': [],
  'replay-commit/honest': [],
  'replay-commit/hostile': [],
  'replay-harmless/honest': [],
  'replay-harmless/hostile': [],
  'replay-key-package/honest': [],
  'replay-key-package/hostile': [],
  'replay/honest': [],
  'replay/hostile': [],
  // 160 (a commit at 181 s that removed two members, counted as keys lost to the replay; never traced) was listed in the
  // four plans that replay welcomes, heartbeats or capabilities, and left the list when members of a split Talk began to
  // ask the lowest id to let them in (groupSplit.ts). With that switched off the seed fails as before; with it the run
  // takes another path early on and the removal does not happen. What caused the removal is still not known.
  'replay-welcome/hostile': [],
  'replay-heartbeat/hostile': [],
  'replay-capability/hostile': [],
}

export const KNOWN_CLOCKS: Readonly<Record<string, readonly number[]>> = {
  // Both seeds listed here left when members of a split Talk began to ask the lowest id to let them in (groupSplit.ts):
  // 120 (H-L2-06, two groups with the same epoch number, which now see by the lowest id's frames that they are two) and
  // 1 (three members one epoch ahead of five for the whole limit; never traced).
  'all/honest': [],
  'all/hostile': [],
  'drift/honest': [],
  'drift/hostile': [],
  'extreme/honest': [],
  'extreme/hostile': [],
  'none/honest': [],
  'none/hostile': [],
  'offset/honest': [],
  'offset/hostile': [],
  'steps-back/honest': [],
  'steps-back/hostile': [],
  'steps-forward/honest': [],
  'steps-forward/hostile': [],
  'steps/honest': [],
  'steps/hostile': [],
}
