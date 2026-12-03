VERDICT: NO BLOCKER (0 BLOCKER, 0 SHOULD-FIX, 1 NIT)

Delta review of PR #962: branch `fix/artex-recheck`, commit `db1aaaa62`, base `40dbfe618` (`git diff 40dbfe618 db1aaaa62`).

## What I checked

- **Finding 1 (missing tests for the wrapper and the session-list path): resolved.**
  - `TestBuiltinTURNCredentialDiesWithASessionEndedFromTheList` ends a second session via `/api/auth/sessions/revoke-others`. It asserts 401 for the ended credential and that the acting session's credential still works.
  - `TestSignOutsReachTheBuiltinRelayAndTheHub` covers four cases:
    - A failed token-version read retires nothing, and the credential still allocates.
    - A version read of 2 retires the version-1 credential with 401.
    - `DisconnectSession` yields 401.
    - Every call is passed on to the hub; the test checks 2 `DisconnectUser` calls and 1 `DisconnectSession` call.
  - `TestAccountHandlersUseTheHubAsIsWithoutTheBuiltinRelay` covers the nil-relay case, where the plain hub is returned.
  - The tests are sound. They are single-goroutine, so the plain map in the version stub has no race. They use the same `allocateOn` helper and relay harness as the integration tests, and they assert the "401" answer rather than just any error.
- **Finding 2 (comment on `maxEnded`): resolved.** `revoke.go` now says "arbitrary live entries" and states that the effect is 486 and never an allocation. This is accurate. There is no code change in the production path.
- **Finding 3 (doc wording): resolved.** `doc/operations.md` now lists sign-out everywhere, password change, disabled account and deletion as 401. It lists a ban (until its delayed disconnect) and an expired session as 486. This matches the code: `SetDisabled` and the erasure bump `token_version` before `DisconnectUser`, while ban uses `banDisconnectDelay`.
  - One small nit remains: an expired session's credential is never valid past the session expiry (the credential is minted capped to it), so it would normally be refused as expired before it gets to the 486 path. The text is conservative and harmless.
- **Finding 4 (sweep): my finding was wrong, and I withdraw it.**
  - `internal/auth/authn/session_sweep.go` (`RunSessionSweep`) calls `h.disconnect(jtis)`, which calls `Live.DisconnectSession`. `Live` is the wrapped `relayLive`, so inactive sessions that the sweep signs out do reach `EndSession` and get 401.
  - The sweep's other deletions (expired sessions, and sessions whose token version no longer matches) need no relay notification. Expired credentials are already refused, and a version mismatch was already told to the relay through `DisconnectUser` when the version moved.
- The delta contains no production-code change besides the comment. No new locking, memory or abuse surface is introduced.

## What I ran

- `go test ./internal/server -run 'SignOuts|UseTheHub' -count=1`: ok.
- `go test -tags=integration ./internal/server -run TestBuiltinTURN -count=1`: ok.
- `go vet ./internal/server`: clean.
- `make staticcheck`: clean.
- `make complexity-check`: clean.

## What I did not check

- The full `make check`, the race detector on the new server tests, and coverage figures for this delta.
- A live-container raw TURN client.
- The untracked or modified files in `doc/security/reviews/` that were already present in the tree (`README.md`, `2026-12/962.md`). I did not touch them.

## Findings

1. **NIT** — `doc/operations.md`, the new sentence that an expired session's credential is refused with 486. An expired session's credential has itself expired by then and is refused at the auth handler with 401. The statement is only conservative, so no change is needed.
