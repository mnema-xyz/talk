# Review: the migration test, two tests that depended on the machine, and the production probe

VERDICT: no blocker left. Each part is approved, for the commit named here, by a reviewer who wrote none of it. A second reader was then asked to argue against shipping it and found no reason to hold it.

| Part | Reviewed commit | Files |
|---|---|---|
| Migration test | 5d858423e34551c2fb4988f5d65ac7a4f0d5e616 | `internal/repo/migrations_test.go`, rule 4 in `AGENTS.md` |
| Two tests that depended on the machine | c4ff6859a1bb2f67450cee9e5682cd998665ab2d | `internal/linkpreview/fetch_policy_test.go`, `internal/server/capacity.go`, `internal/server/capacity_test.go` |
| Production probe | 53afafc8ad411f064dbdd5c8587fd62e7736fe55 | `.github/workflows/prod-probe.yml`, `scripts/nightly-gate.py`, `scripts/tests/test_prod_probe.py`, `doc/operations.md` |

All three start from d2dc1a453 and are merged as they were reviewed. The reviewers were agents and changed nothing; mutations ran in scratch copies. This page is shortened from their records by somebody who wrote none of the three parts. Rounds that ended in "do not merge" are part of it.

**Not covered here.** The same pull request also changes rule 9 in `AGENTS.md`, the sentences about approvals in `CONTRIBUTING.md`, `doc/development.md` and `doc/product-status.md`, and the wait in `e2e/tests/vanity-link.spec.ts`. They were written after these reviews and need one of their own.

## Migration test (one round)

The test fails a change that removes, renames or edits a migration that is on `main`. No product code.

**Checked and run**
- On the real files: a rename (staged or not), one changed byte in 0001, a deletion of the newest and of one in the middle, a deletion that is already committed, and a changed comment all turn it red. A new migration stays green: untracked, committed, edited later, renumbered before the merge.
- Two mutants of the test itself are caught: `main` compared with itself instead of its parent, and a check that looks for deletions only.
- Without the history of `main` it skips on a developer's machine and in the integration shards, and fails in the CI job `backend-checks`. The logs of a pull request run and of a push run show that this job fetches the whole history.
- No nightly sweep runs this package, so the test cannot turn a night red.
- The package passes with the race detector.

**Findings:** none that hold the merge. Three notes:
1. If such a change were merged all the same, `main` is red for one run only. The next change is compared with a `main` that already lacks the file (`internal/repo/migrations_test.go:53`).
2. Started alone by hand without `-count=1`, Go may answer from its cache after a deletion. CI and `make test` use `-count=1`.
3. A new CI job that runs all tests in a shallow checkout turns red until it gets `fetch-depth: 0`. That is intended, and the message says it.

## Two tests that depended on the machine (two rounds)

**Findings of the first round** (257a2ac65, "do not merge"), both fixed in c4ff6859a:
1. BLOCKER, `internal/linkpreview/fetch_policy_test.go:81`: the two IPv6 cases were skipped on a machine without IPv6. CI counts a skip as green, so a runner image that lost IPv6 would have hidden them. With `CI` set they now fail.
2. BLOCKER, `internal/linkpreview/fetch_policy_test.go:114`: the comment named a test that had no unique-local address. A guard that lets `fd00::/8` through would have passed this package on a machine without IPv6; only `internal/ssrf` would have caught it. `[fd00::1]:80` is on the list now.

**Checked and run**
- The one product file, `internal/server/capacity.go:111-125`: the snapshot gets the same two values as before (cores and memory limit of the machine), now as arguments. Nothing changes for a user.
- In a container with two CPUs the old capacity test fails and the new one passes.
- With "this machine has no IPv6" simulated: red with `CI` set, green with two skips without it.
- Caught mutations: the guard accepts every address, or lets `fd00::/8` through; the estimate ignores the upload limit; the snapshot passes 0 cores or ignores its argument.

**Not checked:** a real machine without IPv6. No test can notice that the check for `CI` itself is taken out.

## Production probe (two rounds)

The workflow asks GitHub for minutes 7, 22, 37 and 52 instead of every quarter of an hour, four runs an hour as before. Its header and `doc/operations.md` no longer promise 15 minutes. The probe script, the permissions and the issue it opens and closes are unchanged.

**Findings of the first round** (0f91b65ee, approved with two remarks), both fixed in 53afafc8a and read again:
1. Header of `.github/workflows/prod-probe.yml`: it said GitHub documents :00, :15, :30 and :45 as busy. The documentation names only the start of every hour. The text now says which part is documented and which is our guess.
2. `scripts/nightly-gate.py:72`: the reason still said "every 15 minutes". Text only; the list of gated sweeps is the same.

**Checked and run**
- The numbers in the text, measured again through GitHub's API: 30 scheduled runs in 160 hours, 2.7 to 11.5 hours apart.
- Caught mutations: the old schedule, a minute at :15, the old promise in the docs, "No run is no news" taken out.
- The two tests of the second round fail on 0f91b65ee and pass on 53afafc8a.

**Not checked:** whether the new minutes bring more runs. Only GitHub's schedule can show that.
