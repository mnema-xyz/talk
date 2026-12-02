VERDICT: NO BLOCKER

DELTA REVIEW of commit 1a3988945 ("fix(security): count new forum posts against the posting budget", PR #957 head), on top of 12c9daec7. Read-only; the mutation ran in a scratch worktree that was removed.

## What I checked

- `internal/chat/messages/api.go`: the new `LimitPosts(r)` returns `r.With(PostLimit.By(auth.UserKey))`, or `r` itself when `PostLimit` is nil (same behaviour as before). `Mount` uses it for `POST /channels/{id}/messages`.
- `internal/chat/forum/handler_forum.go:59`: `POST /channels/{id}/posts` now goes through `a.Messages.LimitPosts(r)`. `forum.API.Messages` is the same `*messages.API` built by `chat.Handler.messages()`, which carries the one shared limiter, so both routes draw on one per-member budget (the test confirms it). `a.Messages` is a required field of the forum API, and the existing forum tests still pass, so there is no nil dereference.
- Docs: `api/openapi.json`, the swagger comments and `doc/upgrade.md` all say the budget is shared. The `PostsPerMinute` comment is updated. The wording is consistent.
- Other member routes that create a new message, and how each is bounded:
  - `POST /channels/{id}/messages` (new limit) and `POST /channels/{id}/posts` (new limit, this commit).
  - Slash commands (`slashcmd` calls `Posts.Post`) run only through `POST /channels/{id}/interactions`, which has the `bot_invoke` limiter of 20 per minute per member.
  - `POST /channels/{id}/polls` has its own `creates` limiter.
  - Forwarding has `ForwardLimit`.
  - Scheduled messages are created through the `changes`-limited route, and the scheduler posts only what was created through it.
  - Uploads (`/channels/{id}/upload`) are under the 60 per minute `uploadsPerUser` budget.
  - DM creation and adding DM members use the `DMLimit`. Messages inside a DM go through the channel messages route.
  - Bot API and incoming webhooks have their own limits and are not member routes.
  - `grep "INSERT INTO messages"` shows one production insert (`messages.go:298`) behind `insertMessage`. The remaining `Posts.Post` callers are the ones listed above (`handler_messages.go`, `botapi.go`, `slashcmd.go`, `later/scheduled_send.go`). I found no other member route that bypasses a per-route budget.
- AGENTS.md: English only; the files are small; the test is named after the behaviour (an existing test was extended, not a coverage-only test).

## What I ran

- `go build ./...`: ok.
- `go test ./internal/chat/... ./internal/repo/ -count=1`: all ok.
- `go test -tags=integration ./internal/server/ -run 'TestPostingMessagesIsLimited|Forum' -count=1`: ok.
- Mutation in a scratch detached worktree (`review-wt2`): reverted line 59 to a plain `r.Post(".../posts", ...)` and ran `go test -tags=integration ./internal/server/ -run TestPostingMessagesIsLimited -count=1`. It failed as intended: "a forum post went around the posting budget: 201 ...". The worktree was removed and the main tree is clean.

## What I did NOT check

- I did not run e2e, `make check` or the full integration suite again for this commit (the full suite passed on 12c9daec7; only forum routing changed).
- I did not check whether the web forum composer handles a 429 with `Retry-After` as the chat composer does (the outbox retry path was reviewed for chat only).
- I did not run `make openapi` to confirm the committed `api/openapi.json` is byte-identical to the generated one (the diff is limited to the two description strings).

## Findings

1. NIT: a member who creates forum posts and chat messages shares one 120 per minute budget, so a burst of one can delay the other. This is intended ("shared"), documented, and far above normal typing, so no action is needed.
2. NIT: `/channels/{id}/interactions` limits slash commands to 20 per minute, separately from the 120 posting budget. A member can add up to 20 `/shrug`-type messages a minute on top of 120 posts. That is a small, bounded amount and not a bypass.

No BLOCKER or SHOULD-FIX findings. The SHOULD-FIX from my first report (forum post creation bypass) is resolved.
