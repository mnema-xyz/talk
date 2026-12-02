VERDICT: NO BLOCKER. The delta fixes SF2, and the new test catches the race.

Reviewed head: 5e587a3add8acd924d9631d26c587fcb8261f250. This is the delta from 754922848, the head of the first report ([954](954.md)). It has one code change, in `internal/auth/authn/two_factor_login.go:48-61`, plus the new test and docs. The review was independent and read-only; mutations were done in a scratch worktree that was removed afterwards.

## What I checked
- **Serialisation.** `openChallenge` now runs `pg_advisory_xact_lock(hashtextextended('login_challenge:' || $1::text, 0))`, then the `DELETE`, then the `INSERT`, all in one `pgx.BeginFunc` transaction. The lock is per account.
  - It is released at commit or rollback. `BeginFunc` rolls back on any error, so a failure cannot leave the lock held or a half-applied delete.
  - Under Read Committed, the second sign-in waits on the lock and then runs its `DELETE` with a fresh snapshot. It sees the first one's committed insert and removes it. Exactly one challenge is left, and it is the last writer's. This also covers the reverse interleaving, where B's delete removed A's fresh row after A had returned it.
- **Deadlock and contention.** The transaction takes only this one lock, and a single row-level lock set follows from it. Two accounts never share a lock except by a 64-bit hash collision, which would only serialise them. The critical section is two short statements. A password hash is not held inside it, because `openChallenge` runs after the password check.
- **Pool use.** Each call holds one pooled connection for the transaction. Waiters hold a connection while they wait on the lock, but the wait is brief and the sign-in rate limits bound it. I see no starvation risk beyond what the login routes already allow.
- **Error handling.** Errors propagate. The returned struct is still built when `err != nil`, as before, and callers already handle the error.
- **Parameter types.** The `$1::text` cast with a `uuid.UUID` argument works. The test passes, which exercises it.

## What I ran
- `go build ./...` and `go vet ./internal/auth/authn/`: clean.
- `go test -tags=integration ./internal/server/ -run 'TwoFactor|Challenge|ParallelSignIns|ANewSignIn' -count=3`: pass.
- **Mutation in a scratch worktree** (detached at 5e587a3ad, since removed): I deleted the advisory-lock statement and kept the transaction. `TestParallelSignInsLeaveOneOpenChallenge` then failed 10 of 10 runs, with 5 or 6 open challenges left each time. The test therefore reliably detects the race, and a transaction alone is not enough.

## What I did not check
- Behaviour under real production load or a large pool.
- The `make check` gates, coverage, and the docs and README table entry. I only looked at the code, the test and the diff stat of the docs.
- The wording of the author follow-up section in `954.md`.

## Findings
No BLOCKER or SHOULD-FIX.

NIT: `internal/auth/authn/two_factor_login.go:44` still runs `DELETE ... WHERE expires_at < NOW()` outside the transaction and outside the lock. It touches only expired rows, so it is harmless. It adds one extra round trip.

SF2 is fully fixed. The earlier N3 (a password holder can close the owner's in-flight challenge) is unchanged by design.
