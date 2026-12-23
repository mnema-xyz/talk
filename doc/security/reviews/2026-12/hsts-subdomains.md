# Review: HSTS covers the names below the host only when asked

VERDICT: no blocker left after three rounds. The last head is approved by a reviewer who wrote none of it, and by a second reader who was asked to argue against shipping it.

Reviewed commit: 70ea4b430a3779c1c374b4d40c47b1efc011192b, based on d2dc1a453. CODEOWNERS path: `internal/httpx/`. The reviewers were agents and changed nothing; mutations ran in scratch copies. This page is shortened from their records by somebody who wrote none of the change. Rounds that ended in "do not merge" are part of it.

**The change.** The server sends `Strict-Transport-Security: max-age=63072000`. `includeSubDomains` is added only with `HSTS_INCLUDE_SUBDOMAINS=true`; until now it was always there, without a setting. The new default is the project owner's decision.

**Order.** The change is merged after 3.3.32 is released: both documents count 3.3.32 among the versions with the old header, and a test holds them to it.

## What the old header protected, and what does now

- The names below the app's host were safe from a downgrade to plain HTTP in every browser that had visited the app. This matters when the app runs on a main domain such as `example.com`. Now only the setting does that, and nobody is told: whoever relied on it has to read the upgrade notes.
- The app's own host is as safe as before. The session cookie has the `__Host-` prefix, so a page on another name cannot set it; the known-device cookie is signed.
- The other side: with the old header, an app on `example.com` broke a plain-HTTP service on `nas.example.com` for two years, in every browser that had visited once.

## Findings

**First round** (4fac273c4, "do not merge"), all fixed in d60d8a53b:
1. BLOCKER, `deploy/platforms/*/docker-compose.yml`: the four platform templates did not pass the setting on, so it was silently ignored there. A test now checks every compose file that lists the app's environment (`internal/repo/deploy_platforms_test.go:60`).
2. BLOCKER, `doc/operations.md` and `doc/upgrade.md`: they did not say that `docker compose pull` leaves an older compose file as it is, and that the file needs one more line.
3. BLOCKER, `internal/server/router_routes.go:30`: with `false` in place of the setting every test stayed green. A test now reads the header of the real router.
4. BLOCKER, `SECURITY.md` and `.env.example`: `includeSubDomains` was said to reach every name below the host's domain. It reaches the names below the host that sent the header.

**Second round** (d60d8a53b): the code was approved, the text was not. Fixed in 70ea4b430:

5. BLOCKER, `doc/operations.md:326`: a paragraph had lost its beginning, and it named 3.3.31 as the last version with the old header, although 3.3.32 sends it too. Two tests now cover both.

**Third round** (70ea4b430, approved): only the two documents and one new test file differ from the second round.

6. NIT, open, `SECURITY.md:697`: "in production and over TLS" should read "in production, over TLS, or behind a trusted proxy that reports HTTPS". That is what the server does and what `doc/operations.md` says.

## What was checked and run

- Ten single edits in the second round, all caught by the tests: the setting not handed over, the default switched to true, `includeSubDomains` always or never sent, one template without the line, the default changed in a compose file, the header sent over plain HTTP outside production, a shorter `max-age`, a bad value accepted.
- Both tests of the third round fail on the text of the second and pass on 70ea4b430.
- `SecurityHeaders` has one caller in the product, and nothing else in the repository sets this header (search over `web`, `internal`, `deploy` and `doc`).
- A value that is not a boolean stops the start with a clear message. No migration; setting the variable brings the old header back.
- The texts against the code, RFC 6797 and the five compose files: how a stored rule leaves a browser, the two years, `max-age=0`, no `preload`.

## What was not checked

- No browser was used. That a browser replaces the stored rule at its next visit was read in RFC 6797; the steps to delete it by hand were not tried.
- The Unraid templates, which live in another repository, and a proxy that sets this header of its own.
