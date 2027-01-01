# Security Policy

## Supported versions

Mnema Talk is a small, self-hosted, non-commercial project. **Only the newest
release gets security fixes.** A fix comes out as a new release; no older line
gets one, and neither do forks or unreleased commits. So keep your server on the
newest release ([doc/upgrade.md](doc/upgrade.md)). If your image tag follows one
line (`:X.Y`), change it when a new line comes out
([doc/updating.md](doc/updating.md#2-choose-how-to-update)): the old tag gets
nothing more. Desktop clients refuse
web bundles below the release that carries the latest marked security fix, see
[doc/desktop-trusted-client.md](doc/desktop-trusted-client.md).

Which interfaces are stable and how they may change (deprecation, removal only
in a major release) is described in [doc/api-stability.md](doc/api-stability.md).

## Reporting a vulnerability

Please report security issues **privately** through GitHub's private
vulnerability reporting:

> <https://github.com/mnema-xyz/talk/security/advisories/new>

(Repository → *Security* → *Report a vulnerability*.)

Helpful details: the affected component or endpoint, steps to reproduce, and
what an attacker could achieve. You can expect an acknowledgement within 7 days.

**Please do not open public issues or pull requests for security problems** and
do not disclose them publicly before a fix is available. Do not run scanners,
brute-force or load tests against instances you do not operate; run the stack
locally instead (`make up` or `make dev`).

## Audit package

[doc/security/audit-package.md](doc/security/audit-package.md) collects what an
external security review needs in one place: scope and versions, architecture
and data flows, threat model, cryptographic design, a generated inventory of
routes and events with their authentication, the controls, the results of the
internal reviews (1.0, 1.1, 1.2), known limitations, how to run a test instance
and suggested focus areas.

## 1.0 internal security review

Before 1.0.0 the project reviewed its own code in six lanes: authentication and
sessions, permissions, content and media, integrations (webhooks, bots, link
previews), realtime and voice, and the supply chain (CI, signing, updates). It
is an **internal review, done on 2026-10-22, not an external audit**; no
independent audit exists yet ([doc/product-status.md](doc/product-status.md)).
That review covered the code as it was before the later scope additions
(e-mail/SMTP, two-factor sign-in, account deletion and export, Web Push and
the installable app); those were reviewed per change by automated security
review plus a final verification pass, not by the six-lane review.

Result: 0 Critical, 0 High. Every Medium finding is fixed, with a test that
fails without the fix, and the behaviour changes are listed in
[doc/upgrade.md](doc/upgrade.md#09x--100). Deliberately deferred past 1.0:

- **RT-4, frame format version 2.** Closed in 1.2.0: version 2 media frames
  (no line binding) are neither sent nor opened any more (see the media frame
  section below).
- **RT-6, regroup collusion** (Info). Two colluding members, or the server, can
  make a listener who hears nobody else regroup; rate-limited, no worse than the
  denial of service the server already has.

Closed in 1.1:

- **SUP-05, image signature check in the updater.** "Update now" now verifies
  the cosign signature and the build provenance of the new image before
  anything is pulled or restarted, and refuses otherwise; see
  [Self-update sidecar](#self-update-sidecar).
- **Legacy bot tokens without an issuer.** A token created before 1.0 is bound
  to its likeliest issuer the first time it is used after the upgrade, and the
  admin console lists the ones not bound yet; see
  [doc/bots.md](doc/bots.md#tokens). No token was revoked for this.

Remaining Info-level items of the review are not listed individually.

## 1.2 internal security review

The 1.2 additions (Talks and lobbies, stages, automod, sessions, scheduled
messages and reminders, forum and poll changes, the Discord structure import,
account export and deletion extensions) went through the same kind of
**internal review**, not an external audit. Result: 0 Critical, 0 High. Every
Medium and the Low findings that name a concrete misuse are fixed with a test
that fails without the fix. Deliberately accepted:

- **Scheduled messages burst.** Messages scheduled for the same second go out
  in one sweep per member (at most 50 pending per member). Slow mode, the
  direct message gate, blocks, automod and the permission checks still apply at
  send time; only the per-request rate limiter does not, because there is no
  request. The cap bounds the burst.
- **Duplicate ids in a Discord template.** A template with two roles or
  channels of the same Discord id can attach overwrites to the wrong imported
  object. Real templates have unique ids and the fetch is pinned to
  discord.com; the preview and the plan hash only guard against a change
  between preview and apply. Review the imported channels' permissions after
  an import, as the import page says.
- **Moderation timeline and Manage reports.** The per-member moderation
  timeline (reasons, role changes, Talk kicks) is readable with *Manage
  reports* alone, independent of *View audit log*. This is intended: handling
  a report needs the history. Grant the permission accordingly.
- **Stage and reaction rate gates reset on reconnect.** The windows for stage
  commands and reactions start over when a member's last connection closes.
  They are bounded by the connection rate limit, like the voice gate.

## Activity totals (privacy model)

A member's time in Talks and number of messages reach others only while the
community shows them and the member has not hidden theirs. The server enforces
it where the totals leave it (`internal/activity`): the member list, the profile
and the `user_stats` event; a sweep over every GET route and all sockets checks
that a hidden total reaches nobody but its member. For everybody else the answer
is, byte for byte, that of a member who has none yet. The Owner may look at hidden
totals of one member at a time; the member is told, and the notice is written in
the same transaction before the totals go out. No role gets that. **Limits:** the
totals go on counting while hidden, and whoever operates the server or holds a
backup can read them in the database without a notice. The Owner can also set a
member's password, sign in as that member and read them there without a notice;
the member can then no longer sign in, and the audit log records the password
change. Who writes and who is in
a Talk stays visible to those who can see the channel, so a patient observer can
count for themselves. Design: [doc/roles-and-permissions.md](doc/roles-and-permissions.md#activity-totals).

## Direct messages (privacy model)

Direct messages (1.1) are conversations of two to ten members. Their privacy
model, in short; the design is in [doc/architecture.md](doc/architecture.md#direct-messages).

- **Who can read.** Members of the conversation, nobody else: the Owner,
  Administrators and moderators have no route to it (REST, WebSocket, search,
  media, push, audit all test membership). A moderator sees only what a member
  chose to report: the reported message and up to 20 around it, copied at the
  time of the report.
- **Not end-to-end encrypted.** Like channel text, a conversation is readable
  by the server and by whoever operates it or holds a backup or database
  dump. Operators can read the `messages` table; this is the same trust as for
  channel text, and there is no plan for text E2EE. Attachments of a
  conversation are served only to its members.
- **Blocks cannot be probed.** Every refusal about another member (a block,
  their `dm_policy`, a disabled account, an unknown id) is one 403 text, and
  `can_send` and every list say nothing about a block.
- **Abuse limits.** 3 tries a minute and 10 new conversations a day, a cap of
  two messages before the other side has answered (in a group, also 20
  messages an hour for a member while a silent member has them in their adder
  chain (they added that member, or someone who did),
  counted even if the messages are deleted, and 30 additions a day, also
  counted when the added members leave, and when a group is started), at most 10 members per
  conversation and 100 group conversations per member, *Send direct messages* as a permission (default on),
  a community switch (default on) and a per-member `dm_policy`.
- **Side channels removed.** Private messages do not move the public message
  counters or the public message numbering, are absent from the audit log,
  bot and webhook events and the admin media list.
- **Server-side enforcement** of all of it; the UI only hides what a member
  cannot do.

## Anonymous polls

An anonymous poll hides who chose what from every member, moderator and
administrator in the app. Mnema never stores which option a member chose: only
that the member voted (`poll_voters`, no timestamp) and ballots without a
member (`poll_anon_ballots`) that are folded into per-option counters. An
operator with direct access to the database server (WAL, transaction ids or
statement logs) could, in theory, still correlate the timing of a vote. Do not
rely on it against that operator. An anonymous poll pushes no running tally
at each vote (it announces the result when it ends), but the counts of a
running poll are readable, so in a very small audience the choice of the last
voter follows from the result.

## Blocks and reports

A block is private: the blocked member is not told, and nothing about it is
visible to them (see "Blocks cannot be probed" above). The blocker's web app
collapses the blocked member's messages, and their mentions, replies and
messages create no inbox entry, mention count or push for the blocker (the
mentions inbox excludes direct messages entirely; in any conversation, group
direct messages included, unread counts, mention counts and last-activity time
leave out messages by members the reader blocked, and push recipients skip
blockers). This is decided when the entry is listed or the push is sent, on the server. Reports are the other
way: a member reports a message they can see, and the report stores its own
copy of that message and up to 20 around it, so editing or deleting the
original does not change what the moderators read. Only the Owner,
Administrators and holders of *Manage reports* (off by default) can open the
queue, and reading a report needs no access to the channel. A report of a
direct message shows only that copy, never the rest of the conversation.
Deleting an account blanks its text in every report copy and cuts the links
to the account. Details: [doc/moderation.md](doc/moderation.md#blocking-and-reports).

**Automod and moderator notes (1.2).** Automod entries use the same queue. A
blocked channel message is kept in the entry as the text that was refused;
for a direct message automod keeps no text at all, only who broke which rule.
Moderators with *Manage reports* can also write private notes about a member.
A note is moderator data: the member never sees it, it is not in their data
export, the audit log records that it was written but never what it says, and
when the account is erased the notes stay, attached to the tombstone, until a
moderator deletes them. Details: [doc/moderation.md](doc/moderation.md#automod).

## Forwarding (a reference, not a copy)

A forwarded message stores a reference to the original (`forward_of`) and the
forwarder's own comment, never the original's text. The quote is produced when
a reader asks for it (`GET /api/messages/{id}/forward`) from what that reader
may see at that moment, so a hidden channel's text cannot reach someone through
a forward, whoever forwarded it: not in message lists, search, the inbox, push,
the export, WebSocket events, or the payloads of bots and webhooks, none of which holds an id or any text of
the original (only `forward: {forwarded: true}`). Every refusal of a
forward is one 403 text, so a forward cannot probe channels, conversations or
blocks. The ids of the original are returned only to readers who may see it. Saved messages are a
private list of references with the same read-time check, conversations by
membership.

## Channel slugs (speaking addresses)

Channel addresses (`/c/general`) are slugs. What they could reveal, and what limits it:

- **Visibility.** `slug` and `previous_slugs` are part of the channel object, so only members who may see a
  channel receive them. There is no endpoint that resolves a slug; the web app resolves against the channels it
  already holds, and an unknown address and a channel the member may not see give the same answer.
- **Collisions.** A slug is unique on the server, former slugs included. When a name collides, the channel's own
  slug gets a suffix from the first 6 hex characters of its own id (more only if that collides too) (`plans-0f3a9c`), never a running number, so the
  suffix does not count other channels. A channel manager (the *Manage channels* permission) can still infer that
  some channel already uses a slug when theirs gets a suffix; this is accepted, as managers administer the
  channel structure.
- **Temporary Talks.** The leader of a temporary Talk may rename it without *Manage channels*. Its slug is fixed
  at creation (`talk-` and the first 8 hex characters of its id), is never changed by a rename and never enters
  the slug history, so a leader learns nothing about other channels. No name-based slug can take that shape.
- **Hoarding.** A channel keeps its newest ten former slugs; older ones become free again and their links no longer
  resolve. Only renames by members with *Manage channels* reach the history.

## Known open defects

Defects that were reproduced and are not fixed in the current release. None
lets anyone read or change what they may not. The finding files, with the
repro and the severity scale (S1 the worst, N no defect today), are in
[doc/security/findings/2026-11-hunt](doc/security/findings/2026-11-hunt/README.md);
an entry leaves this list with its fix.

- **The login limiter under a flood of fresh keys (H-L8-01, N, claimed S4).**
  The in-memory limiters are bounded; when one is full, a flood of new keys
  can evict an entry that has counted failures but is not locked yet (for
  example an account close to the account-wide cap), or a window that is at
  its limit, and that count starts over. Eviction deletes the stalest entry
  of a random sample of 32 and prefers unlocked ones, so a locked entry goes
  only when all 32 sampled entries are locked; in the hunt's flood at the
  full cap a locked entry survived. Each evicted count costs the flooder
  about 67,600 failed sign-ins, each a password hash, so the flood is bounded
  by the server's own hashing throughput: measured on a 4-core host it gives
  10 to 15 times fewer guesses than waiting out the lock, and the break-even
  is at about 40 cores. While it lasts, sign-ins answer 503. Pinned by
  `internal/httpx/limiter_eviction_steering_test.go`; no fix planned.
  [Finding](doc/security/findings/2026-11-hunt/h-l8-01.md).

- **SFU memory per member who joined and left (H-L8-05, S4).** For the life
  of a viewer's media connection, the SFU keeps a few kilobytes (3 to 4 KB
  measured) for every member who joined and left the Talk meanwhile, inside
  the WebRTC library (Pion keeps a read stream for the late RTCP reports of
  every stopped sender until the connection closes). Operators see the memory of long Talks with much
  coming and going grow; it is released when the viewer leaves. Since 3.0.10
  it is bounded by the renewal of a connection at its sender cap (see "Media
  connection limits" under [Security model (summary)](#security-model-summary)).
  [Finding](doc/security/findings/2026-11-hunt/h-l8-05.md).

- **A stopped stream's capped buffer (residual of H-L8-07).** A report that
  arrives in the moment a sender is made or stopped can leave one stream with
  its small capped buffer. "Media connection limits" under
  [Security model (summary)](#security-model-summary) states the bound; the
  fix is described by its
  [review](doc/security/reviews/2026-11-hunt/h-l8-07.md).

- **An edit to empty text after the last attachment went (H-L7-10, N,
  latent).** An edit to empty text that waited for the message while its last
  attachment was removed is accepted, leaving a message with neither. No
  route removes an attachment from a live message today, so nothing reaches
  it; a test pins the behaviour.
  [Finding](doc/security/findings/2026-11-hunt/h-l7-10.md).

## Security model (summary)

In short: members join by invitation only. Microphone, camera, screen video
and screen audio are end-to-end encrypted in the browser (MLS, keys rotate about
every 30 minutes, signed frames, a safety code to compare), so an honest server
cannot read them (a voice message is another thing: it is stored like a file, is
not end-to-end encrypted, and the operator could listen to it); an active or compromised server is out of scope because it
serves the web app's code. Text messages and attachments are readable by the
server. The desktop client removes server-served JavaScript by running a signed
web bundle. Release images are signed with cosign. The sections below give the
details and the limits.

- **Invite-only.** There is no public registration. The Owner (configurable,
  default `admin`) and members whose role holds *Manage invites* create invite
  codes in the admin area; members holding *Create invites* (since 3.3, on
  @everyone only on a fresh install) create their own, always with an expiry
  and a use limit within the bounds the admins set
  ([doc/invites.md](doc/invites.md)).
- **Community icon (public, like the name).** `GET /api/community/icon` needs
  no session, also on an invite-only server: the community name next to it is
  public already (`GET /api/health`, the sign-in page, link previews) and an
  icon is meant to be seen. Only the Owner and Administrators set it. The upload
  is decoded and redrawn as two square PNGs, so metadata and anything hidden in
  the container are gone and SVG never gets in; the route answers a fixed set of
  sizes from stored files, has its own per-address rate limit and carries no
  member data.
- **Vanity link (`/join/<name>`).** One optional short address the Owner or an
  Administrator sets (only the Owner may turn on sign-ups, enforced
  server-side). While it is not active it only shows a
  "not active" page and never bypasses invite-only registration. If the Owner
  switches on *Link active*, it is a deliberate permanent public invite (unlimited, no
  expiry; the guessable name is public by design, so the strong-code floor does
  not apply to it) that goes through the same registration, limits and raid
  protection as any invite; off or removed, it stops working for new sign-ups at once. Its
  preview (`GET /api/join/<name>`) is public and shares the invite preview's
  rate limits and says only whether the link exists, the community name and
  whether it takes sign-ups; the name is never reflected into a page unescaped
  and an unknown name gets the generic page.
- **What the server says before sign-in.** Three reads besides the invite
  preview need no session, each with only what a signed-out client needs:
  `GET /api/health` (version, `web_client_api`, the optional features, the
  community name and icon, `PUBLIC_URL`: the desktop client checks its contract
  against them before anyone signs in, and the feature list is fixed per release,
  so it says nothing the version does not), `GET /api/auth/options` (whether
  password reset by mail is offered, the community name and icon) and
  `GET /api/legal` (the operator details and privacy-policy facts the operator
  set in `LEGAL_*`: they must be readable before sign-up, Art. 13 GDPR, and the
  sign-in page links them). None names an account or a member.
- **API reference.** `/api/docs` and `/api/openapi.json` are off by default
  (`API_DOCS_ENABLED`) and then served to signed-in members only. The document
  is the one published in this repository (`api/openapi.json`); it grants
  nothing, every route enforces its own permissions.
- **Invite preview (the one public read).** `GET /api/invites/{code}` needs no
  session so an invite link can show the community's name before sign-up. It
  answers `{"valid": true, "community_name", "expires_at"?}` or exactly
  `{"valid": false}`, and nothing else: no creator, no use counts, no id.
  Unknown, malformed, expired, revoked and used-up codes give byte-identical
  answers, so the endpoint cannot tell an attacker that a code once existed. It
  is rate limited per client address (30 per minute, IPv6 per /64, 429 with
  `Retry-After`), for hits and misses alike, so the answer never depends on
  whether a code exists and nothing is shared between clients (no global brake
  that one attacker could burn to lock invitees out). Distributed guessing is
  made infeasible by the codes, not by a limiter: a generated code has 12
  characters from a 31-character alphabet (about 59 bits), and a custom code must
  be at least 12 characters with 7 or more distinct ones, mixing letters and
  digits unless it has 16 or more characters, and not a common word with little
  around it. Even 2^16 addresses at 30 lookups a minute try about 2^21 codes a
  minute, which covers about 2^40 in a year, far below the 2^59 of a random code.
  Older weak custom codes no longer work (preview and registration treat them
  as unknown); the admin invite list marks them (`weak`: disabled, regenerate).
  Limits are per client address and, for IPv6, additionally per /48. The endpoint answers
  `Cache-Control: no-store`, and a code is only looked up when it has the shape
  the server issues. The community name is the only thing it discloses and the
  Owner chooses it.
- **Community rules.** When the Owner or an Administrator writes rules, members
  who have not accepted the current version (`users.rules_accepted_version`
  below `instance_settings.rules_version`) lose what a timeout takes: sending
  messages, reactions, uploads, joining a Talk and speaking or sharing in one.
  This is part of the permission snapshot, so it holds in REST (403
  `RULES_NOT_ACCEPTED`), in the WebSocket hub (`voice_kicked` with reason
  `rules_not_accepted`, also when the rules change while someone is in a Talk)
  and in the SFU, and fails closed: a member the snapshot has not seen yet
  counts as not having accepted. Reading stays possible. The Owner and bots are
  exempt. Empty rules text enforces nothing, so an upgrade or clearing the
  rules can never lock anyone out. Only the Owner and Administrators change the
  texts, every change is audited, and the rules are shown as sanitized
  Markdown.
- **Owner and roles.** The Owner (the one `ADMIN_USERNAME` account) holds every
  permission and nobody can edit, restrict, disable, kick, rename or overwrite
  them or change their roles, not even a role with *Administrator*. The
  System tab, the storage dashboard and other accounts' passwords are
  Owner-only. Below the Owner, members get permissions from `@everyone` and
  their roles, refined per category and channel; a member can only manage
  roles and members strictly below their highest role and cannot grant
  permissions they lack. Everything is enforced on the server: REST, media
  downloads (a file is only served to those who can view its channel, with a
  404 otherwise), the WebSocket hub (events of channels a member cannot view are
  never delivered, nor who sits in a Talk they cannot see), joining a Talk and,
  in the SFU, sending audio, camera or screen without *Speak* or *Video*.
  Permission changes take effect live: connections are told to refresh and
  members who may no longer join their Talk are removed from it. A permission
  state that cannot be loaded denies access. Details and the resolution
  order are in [doc/roles-and-permissions.md](doc/roles-and-permissions.md).
- **Plain-HTTP deployments.** With a production or staging `APP_ENV` and a
  `PUBLIC_URL` that is not `https://`, session cookies lose `Secure` and the
  `__Host-` prefix. The server starts anyway, logs a warning and shows it under
  Admin > System (see `doc/operations.md`).
- **Sessions.** A signed session token in an `HttpOnly` cookie (`__Host-` prefix
  and `Secure` on HTTPS, `SameSite=Lax`). Each token carries the user's
  `token_version`; changing the password or "log out everywhere"
  (`POST /api/auth/logout-all`) increments it, which revokes every existing
  session of that user immediately, including copied cookies, and closes the
  user's open WebSockets (after a password change the current client
  reconnects with its fresh cookie). Each token also has its own id; signing
  out records it in a small table until 30 days after the token would have
  expired (so a client can still tell a session that merely ran out from one that
  was ended), so a
  copied cookie of that one session stops working at once, and signing out
  also closes the WebSockets opened with that session. Tokens issued
  before this existed carry no id and stay valid until they expire. An open
  WebSocket is re-checked every two minutes against the token version, the
  session id and the token's own expiry, and ends at the expiry; if the
  database cannot answer three checks in a row, the socket is closed rather
  than kept on trust. The browser keeps the session cookie 24 hours past
  its token's expiry, so that a session that ran out while someone was typing
  reaches the server once more and is answered `401` with
  `Mnema-Session-State: expired` (the client then keeps the drafts for a week; messages
  waiting to be sent stay in the browser after any `401`, until the account signs in
  again, another one does, or a sign-out); the
  expired token authenticates nothing, and sign-out removes the cookie at
  once.
- **E-mail address, confirmation and password reset.** An e-mail address is
  optional and belongs to its account alone: no API response about other
  members, the member list or the admin user list carries it, and the audit
  log never stores it. Setting or removing it needs the current password (the
  same lockout as changing the password). A new address starts unconfirmed;
  two accounts may hold the same unconfirmed address, so adding one reveals
  nothing, and only a confirmed address is unique. Mail needs `SMTP_HOST`
  (credentials from the environment or a file, never in the database; TLS is
  required and certificates are verified, `SMTP_TLS=none` is refused in
  production; recipients and subjects are checked against header injection).
  Without it no mail is sent and a saved address is never used. Confirmation
  and reset links carry a 256-bit random token in the URL fragment (never in a
  request line, access log or Referer); only its SHA-256 is stored; a token is
  single use (one atomic UPDATE), expires (24 hours for confirmation, 30
  minutes for reset), is bound to its purpose and, for confirmation, to the
  address it was sent to (a reset token also to the account's session version, so a password change, an Owner password action, "log out everywhere" or a session revocation kills every open reset link), and a newer link retires the older one (the hourly count, the retire and the insert run under one lock per account and purpose, so requests that arrive together still leave one live link and stay within the hourly budget). Reset: the
  request answers `202` with an empty body for every well-formed address, known
  or not, confirmed or not, disabled account or not, and does its work after
  responding, so neither content nor timing tells accounts apart; it is limited
  per client address (10 per hour, IPv6 per /64, 40 per /48) and, silently, per
  address (5 per hour) and per account (5 mails per hour, counted in the
  database so it survives restarts and attacker-chosen keys). Only an active
  account with a confirmed address gets a link. Confirming a reset spends the
  token and sets the password in one transaction, applies the usual password
  policy (the Owner needs 14 characters), revokes every session (token version)
  and known-device cookie, closes open WebSockets and clears the account's
  login lockouts; it signs nobody in. Mail delivery failures never reach the
  client. The Owner's "send test mail" is Owner-only, limited to five per ten
  minutes and audited without recipient.
- **Two-factor sign-in (TOTP).** Optional for every account; the Owner's
  settings recommend it prominently. RFC 6238 (HMAC-SHA1, 6 digits, 30 seconds,
  one step of clock skew either way), enrolled with a QR code drawn in the
  browser (no image service sees the secret) and confirmed with a first code;
  turning it on returns ten single-use recovery codes, once. The secret is
  stored encrypted (AES-256-GCM, bound to the account, under a key derived
  from `DATA_KEY`, or from `JWT_SECRET` when no `DATA_KEY` is set); recovery
  codes are stored as keyed HMACs (59-bit codes, so a database copy alone
  cannot be searched for them). Both secrets can be replaced without losing
  sessions or the second factor: the previous value keeps verifying and
  reading, a sealed secret names its data key and is sealed again under the
  current one on its next use or by `mnema-talk rotate-keys`, and recovery
  codes are checked with the previous key until it is removed
  ([operations.md](doc/operations.md#rotating-keys)). A secret replaced
  without naming the old value leaves the stored secrets unreadable: those
  accounts need a reset (below). Sign-in: a correct password for such an account answers `202` with a
  challenge instead of a session (nothing about the account is revealed before
  the password is right). The challenge is 256 random bits (only its hash is
  stored), lives five minutes, is bound to the account and to its token version
  at that moment (a password change, "log out everywhere" or a disable in
  between kills it), is spent by a successful sign-in, is closed by the next
  correct password for the account (only the newest challenge stays open) and
  takes five code attempts in total, counted atomically. An authenticator code works once (the
  newest accepted step is stored, so a replay of the same or an older code is
  refused); a recovery code works once. Wrong, expired, replayed, used and
  unknown all answer the same `401`. The known-device cookie and the session are
  only issued after the second step. Brute force: attempts of one account are
  serialised, so parallel requests cannot all pass the lockout check; ten wrong
  codes lock the account's second step (escalating, at most 15 minutes); and,
  persisted in the database so a restart does not reset it, 20 wrong
  authenticator codes in any 24 hours refuse authenticator codes for the
  account until the oldest ages out (429), while recovery codes keep working
  (they have their own, much higher budget of 100 wrong guesses a day). Someone
  who knows the password can therefore guess at most about 20 six-digit codes a
  day (about 0.01 % chance), and cannot lock the owner out: a recovery code or
  an Owner reset still gets in. Five or more wrong codes not yet reported make
  the next successful sign-in show a one-time security notice, raise one audit
  entry (`auth.two_factor_alert`, no code) and send one e-mail to a confirmed
  address when the server can send mail. Turning it off or making new recovery
  codes needs the password and a current code; setting up needs the password.
  The Owner can reset a member's second factor (`user.two_factor_reset`, ends
  their sessions). That reset, setting a member's password and generating a
  temporary password for a member take over another account, so each asks the
  Owner to confirm their own password and, while their second factor is on, a
  current code (the same check and lockouts as deleting an account); a request
  without it is refused with 403 and not audited as done. The Owner's own is reset from the host with
  `mnema-talk reset-2fa <username>`. Resetting a password by mail does not skip
  the second factor, and a native sign-in has the same second step
  (`POST /auth/login/2fa`) before any grant is issued.
- **Deleting an account and exporting its data (GDPR Art. 17 and 20).** Both
  are self-service under Account & security and both need the password and,
  while two-factor sign-in is on, a current code (wrong answers count toward the
  usual lockouts), so a stolen session cookie alone cannot do either.
  *Deletion* runs in one transaction and cannot be undone. The Owner account
  cannot be deleted (ownership is not transferable). What goes: profile,
  avatar, banner, e-mail address, sessions (native ones too), tokens, invites,
  reactions, mentions of the member, settings, roles and overwrites, blocks (as
  blocker and as blocked), the saved list, thread follows, direct message
  memberships (a conversation nobody else is in goes with its messages and
  files), every file
  the member uploaded (database rows and objects; the one exception is a
  picture a wiki page still shows, which stays, unlinked from the person, so
  the page does not break), pending and finished exports,
  and the second factor. Reports the member sent or received stay for the
  moderators with the member's text, note and links blanked. What stays: the account row as an anonymised tombstone
  (`deleted-<id>`, "Deleted member", disabled, unusable password hash) and the
  member's messages, emptied of text, link cards and pins (and of the earlier
  versions kept for moderators' edit history), so threads and other
  members' replies stay readable; other members' texts that merely quote or
  @mention the old name are not rewritten. Audit entries about the account keep
  action, time and ids; their names and details are blanked by the one update
  the append-only audit trigger permits (and only inside a transaction that sets
  `mnema.audit_scrub`, never changing ids, actions or times). A test walks every
  foreign key to `users` and fails when a table that refers to a person is
  forgotten. The name `deleted-…` is reserved. A deleted account is final:
  every administrative action treats it as missing (404), the account queries
  count it as inactive, and a database trigger refuses any update that would
  re-enable it or give it a password, name, display name, bio, status, address,
  avatar, role or ban. A write of the member's that is still under way while
  the account is erased (a second tab or device, a retry) leaves nothing
  behind either: a trigger on every table with a foreign key to `users` (a
  test fails for a new one without it) waits for the erasure's lock on the
  account and then refuses a row of the member's own, and writes other
  members' rows without the member: a reply no longer makes them follow the
  thread, and a report no longer names them as the reported account. A role,
  channel overwrite, block or conversation membership another member sets for
  them in that moment is dropped (the request still answers success, as if it
  had come a moment later, when the account no longer exists). A report's copy
  of the conversation written after the erasure holds none of their text or
  files, only the tombstone name and "Deleted member", like the copies the
  erasure scrubs. Their emptied messages
  cannot get text, link cards or a title again, and an audit entry by or about
  the erased account is written without names and details. A file such a
  write had already stored is deleted when its row is refused; if that delete
  fails, the orphan cleanup finds it. *Export* is built in the
  background into the object store under `exports/` (the orphan cleanup
  removes only an archive no export row names), limited to one per account
  per 24 hours by a database lock, is
  streamed into storage while it is made (memory stays at one page of rows; the
  bounds are enforced while writing), can be downloaded within 24 hours
  (an interrupted download leaves it as it was, and only one download holds it
  at a time; after the first complete download the file stays one more hour,
  never past its expiry, and is then swept: the server only knows that it sent
  the last byte, not that a browser, a proxy or a desktop host saved it, and
  without that hour a copy lost after it left the server would cost the member
  the day's export), is swept when expired, and is removed with the account.
  The hour gives a stolen session at most one more hour to take the same file
  (a session stolen before the download could take it anyway); every complete
  download is audited (`auth.export_download`), and making an export needs the
  password. Because
  the download changes state, it refuses requests the browser marks as coming
  from another site (`Sec-Fetch-Site`) and prefetches (`Sec-Purpose: prefetch`),
  so a link or image on another page, or a speculative load, cannot start it.
  It holds the member's own profile, settings, roles, messages (channel names
  only for channels they can still view), reactions, upload list, blocks,
  reports they sent, saved message ids and notes, thread follows, a security
  summary and audit entries about the account as "you"/"staff" without any
  other person's name; it is bounded to 200 000 messages and 64 MiB.
- **WebSocket flood limits.** Every client event has a payload cap (1 KiB for
  ping, typing, speaking and the like; larger only for an SDP answer, an ICE
  candidate, a diagnostic and a media handshake), and a frame too big for its
  type is dropped before it is decoded. On top of the per-connection limits,
  an account has shared limits across all of its connections (frames and events
  per second), so several sockets of one member do not multiply the allowance.
  What it sends for the media group of its Talk has a limit of its own, 30
  messages and 1 MiB a second; more closes the connection. The server checks the
  form and size of these messages, that a key package has keys in the
  usual form, none of them of small order, and that a commit starts from the group's
  current state. It never gets a key and logs none of them, but not all of it is encrypted: the server could read
  key packages, proposed renewals and commits, which show who joins and leaves the
  group, and public keys. Welcome messages are encrypted to the newcomer. ICE candidates in a client's answer SDP get the same
  vetting and budget as trickled ones (no loopback, link-local, multicast,
  unspecified or name addresses, at most 64 per peer).
- **Media connection limits.** Each published track has an ingress budget far
  above what the web client sends; a publisher that stays over it for ten
  seconds is disconnected. RTCP that names an SSRC nothing on the connection
  reads (any PLI, NACK, FIR, REMB, report block, BYE or SDES source) makes
  Pion keep a read stream until the connection closes. The SFU gives such a
  stream a buffer only for an SSRC it might read, and caps that buffer (128
  packets, 16 KB; about 20 KB of heap when full). A stream for an SSRC the
  client declared in its answer, or that the SFU sent and stopped (the late
  reports of an ended track, RTX included), keeps nothing (about 0.5 KB); a report that arrives in the moment a sender is made or stopped can
  leave that one stream with its capped buffer, which the buffered limit counts. A
  member's media connection is closed, logged with the member at warn and
  counted (`mnema_sfu_ingress_dropped_total{reason="rtcp_ssrcs"}`) once it
  named more than 64 SSRCs that are neither, made more than 32 768 of the
  empty streams, or had more than 1024 buffered streams open (a cap counted
  apart from Pion's log line). An SSRC reported from before the answer that
  declares it is forgiven at most once per m-line the connection gains, as
  its stream keeps the buffer; the lines are counted in the SFU's own offer,
  never in the client's answer. A member has one media connection at a time,
  so it holds at most (65 + the offer's m-lines) buffered streams for arbitrary SSRCs
  (about 1.3 MB plus 20 KB per line, under 3 MB for 70 lines) and about 16 MB
  of empty ones before the connection is closed; a client can make the empty
  ones in about two minutes. Every sender the SFU makes on a
  connection (one per subscription switched on, and per track that starts
  or resumes for the viewer) leaves Pion's SRTP state for its SSRCs, about
  160 bytes (about 240 with retransmissions), until the connection closes;
  nothing else of a stopped sender stays. After 32 768 senders the
  connection is renewed: the SFU closes it (counted as
  `mnema_sfu_ingress_dropped_total{reason="senders"}`), the member's
  WebSocket is closed with code 4002, and the client reconnects and resumes
  the call within the grace period, so this is at most about 8 MB per
  connection, and a member switching camera batches of 16 at the event
  budget adds at most about 80 KB a second until then. A camera or screen
  share that its publisher stops and sends again resumes for its viewers (a
  new sender on each) at once ten times, then once every ten seconds; the
  budget belongs to the publisher and source, so a new capture or a rejoin
  does not refill it, and another member cannot drive a viewer's connection
  to that cap. The caps above
  that only abuse reaches end the member's voice with `connection_lost`
  instead, so no seat is left without media.
- **Answers are checked against what the SFU offers.** An answer must have the
  media sections of the offer it answers: as many, in the same order, under
  the same mids. Every section the SFU offers carries one stream, so a section
  of the answer may name one SSRC and, tied to it by an `a=ssrc-group` line,
  its retransmission (`FID`) and error correction (`FEC-FR`) SSRCs; no SSRC
  may appear in two sections. An answer that does not fit is refused before
  the connection reads it, logged with the member at warn, and the offer is
  sent again. The candidates inside an answer get the same vetting and budget
  as trickled ones.
- **CSRF.** State-changing requests and WebSocket upgrades must come from an
  allowed origin (`PUBLIC_URL` / `CORS_ALLOWED_ORIGINS`), on top of `SameSite=Lax`.
  The one exception is the webhook execute route
  (`POST /api/webhooks/{id}/{token}`): it never reads the session cookie and is
  authenticated by its secret alone, so there is nothing to forge.
- **Webhooks** are an admin tool, decoupled from roles and permissions: only
  the Owner and Administrators create or manage them (incoming and outgoing),
  in any channel; no other permission opens them. Whoever holds a webhook's
  token can post with that webhook's settings, nothing more: each webhook has
  its own switches (mass mentions off by default, member mentions, attachments,
  embeds and username override on by default), and an outgoing URL receives its
  channel's events until an administrator changes or deletes it, whoever set it
  (who did is recorded and shown). The execute URL is a bearer secret: 256
  random bits, stored as a SHA-256 hash, compared in constant time and shown
  once; regenerating changes only the token. Wrong ids and tokens are rate
  limited per client address, valid ones per webhook and per channel. A webhook
  posts as a hidden bot account that cannot sign in and is no member; files go
  through the same size and type checks as uploads; embeds are validated, shown
  as sanitized text and links and never fetched from their hosts; nobody who
  cannot see the channel is notified. The token is redacted from access and
  error logs (`/api/webhooks/{id}/[redacted]`). Details and the Discord
  compatibility table: [doc/webhooks.md](doc/webhooks.md).
- **Bots** (see [doc/bots.md](doc/bots.md)) are accounts that cannot sign in
  and authenticate with an API token. Only the Owner and members with *Manage
  bots* create and manage them; *Manage bots* can only be granted by the Owner,
  and a role with Administrator or admin-area permissions can only be given to
  a bot by the Owner. A bot's permissions come from its roles and channel
  overwrites through the same engine as members', but it does not inherit
  `@everyone`: a new bot can reach nothing, and a private channel stays hidden
  from it. A token is 256 random bits, shown once, stored as a SHA-256 hash,
  optionally expiring, revocable, with a last-used time; revoking a token,
  disabling or deleting a bot ends it at once, open connections included.
  Tokens travel in the `Authorization` header only (never in a URL), are
  never logged and never accepted on the cookie routes, which stay behind the
  session and the CSRF origin check (the bot routes read no cookie, so there
  is nothing to forge). Managing a bot needs at least the bot's own rights,
  and every permission change is checked by outcome in one place: only the
  Owner can make a bot elevated (Administrator or an admin-area permission,
  anywhere), and nobody can give a bot more than they hold themselves,
  server-wide or per channel. The gateway checks what a bot may see for every
  event at the moment it is sent, not at connect time; a resume cannot revive
  a session whose token was revoked. Slash commands are run only by members
  who may send in the channel, only for bots that can view and send there,
  and an admin can switch any command off; ephemeral replies are never stored.
  Built-in commands (`/poll`, `/whosin`, `/me`, `/shrug`, `/tableflip`, `/unflip`,
  `/spoiler`, `/nick`, `/thread`, `/msg`, `/timeout`, `/ban` and `/kick`) run on the server behind the
  same checks: the right to send in the channel, a rate limit and options
  validated against the command's definition. The moderation commands check the
  global permission first (*Timeout members*, *Ban members*, *Kick members*;
  the last is off for @everyone; of the built-in roles only Moderator and
  Admin hold it, since migration 0097), then call the same
  service as the admin routes, so the role hierarchy and the Owner's
  protection hold, and write the same audit entry. **Polls** keep anonymous votes anonymous by
  construction: the query that builds a poll never selects voter ids for an
  anonymous poll, so the message, lists, search, the mentions inbox, the
  WebSocket, the gateway, outgoing webhooks and the data export of other
  members cannot carry them; a member's own choice is returned only to that
  member. A vote needs *View channels* and *Add reactions* and is refused
  after the poll ended; concurrent votes by one member cannot leave a
  single-choice poll with two answers, and a vote cannot land after the end.
  Deleting an account removes its votes and the polls it posted.
  Threat model and limits: a bot is as trusted as the roles it was given; a
  leaked token is a leaked bot (revoke it), and the Owner's explicit choice to
  give a bot administrator power is warned about in the interface.
- **Outgoing webhooks and SSRF.** A webhook URL chosen by a member makes the
  server send requests, so `internal/ssrf` guards them: http(s) only, names
  resolved by the server, every answer must be a public unicast address
  (loopback, RFC 1918, link-local, CGNAT, multicast, unspecified, ULA,
  reserved, tunnel ranges and the cloud metadata addresses are refused, also
  as IPv4-mapped IPv6), the connection goes to the vetted address by number
  (DNS rebinding cannot swap it), redirects are not followed, no proxy
  variables are honoured, responses are read to a cap and never stored, and
  delivery logs carry short codes instead of network errors. Operators can
  open specific local addresses with `WEBHOOK_ALLOW_PRIVATE_TARGETS` (off by
  default; metadata and reserved ranges stay closed). Deliveries are signed
  (`X-Mnema-Signature`, HMAC-SHA256 over `t.body`), belong to one channel, send only
  its events to a URL that only administrators can set, and are rate and
  concurrency limited. Pending deliveries are
  stored in PostgreSQL (payloads are the events the server already holds; the
  signing secret is not copied into the queue), bounded per webhook and in
  total, and expire after 2 hours; a retry is signed with the time of the
  attempt actually made, so receivers' replay windows stay valid.
- **Guests** ([doc/guests.md](doc/guests.md)). Somebody who comes
  in through a guest link has no account and is no member: every route, socket
  and relay session of members refuses them, and they have a door, a cookie and
  a form of the messages of their own. What they see hangs on one link to one
  place, and the link counts only while its maker could make it again; this is
  asked every time, not when the link is made. Name and time are the server's;
  a guest is marked in every payload with a person's name, and a name that reads
  as `@everyone` or `@here` is refused. A visit goes on by itself only in the tab
  that was on it; another tab is asked first and may end it, because on a shared
  computer it may be somebody else (a closed tab that the browser brings back
  counts as the old one).
  *Limits.* A link lets in whoever has it, as long as it lives: *Ask me* puts a
  member in between. Nothing proves that a guest is a human or who they are, and
  the interface never says so. A removed or banned person is not recognised in a
  private window. A guest can write down or record what they see and hear.
  *Kept*: name, times and messages until deleted or for `GUEST_RETENTION_DAYS`;
  the address for `GUEST_ADDRESS_DAYS` (7, at most 30) after the visit, up to 30
  while a report is open, told to the Owner alone and in no event, audit
  entry or export (the server's access log has it, as for every visitor); a keyed
  hash of it until a day after the link ended.
- **Security headers.** Strict Content-Security-Policy (no inline scripts or
  JS eval; `'wasm-unsafe-eval'` only so the bundled noise filter can compile
  its WebAssembly),
  `frame-ancestors 'none'`, `nosniff`, a restrictive referrer policy and related
  headers on every response. HSTS (`max-age` two years, this host only) is sent in
  production and over TLS; `includeSubDomains`, which reaches every name below the host that sent
  the header, only with `HSTS_INCLUDE_SUBDOMAINS=true`. Styles are as strict as scripts: `style-src 'self'`
  and `style-src-attr 'none'`, so there is no `'unsafe-inline'` and no
  `'unsafe-hashes'`; injected markup cannot add a `<style>` element or a
  `style=""` attribute. The desktop shells apply this strict policy only for
  web bundles >= 1.1.0; older bundles keep the old policy. The app's own code needs neither (Vue style bindings go
  through the CSSOM, which the policy does not restrict, and component styles
  are files). The one library that wrote inline styles, `emoji-picker-element`,
  is pinned to an exact version and patched while the web app is built
  (`web/scripts/emojiPickerCsp.ts`): its stylesheet becomes a constructable
  stylesheet (`adoptedStyleSheets`) and its `style` bindings are applied through
  the CSSOM. Each patch must match the package source exactly
  once, or the build fails. The Playwright fixtures fail every end-to-end spec
  on any `securitypolicyviolation` event or CSP console message, and
  `e2e/tests/csp.spec.ts` visits the emoji picker, Markdown and code blocks,
  every admin panel and the API reference under the real policy.
- **Trusted Types.** The web app's policy also sends
  `require-trusted-types-for 'script'` and
  `trusted-types vue mnema-markdown mnema-script-url mnema-emoji-picker`,
  enforced, not report-only. In a browser with Trusted Types (Chromium 83+,
  Safari 26+, Firefox 148+) a plain string at an HTML or script-URL sink
  (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `new Worker`,
  `serviceWorker.register`, a script's `src`, string `eval`) throws instead of
  being parsed, and only the four named policies can make a value such a sink
  takes; there is no `default` policy and no `'allow-duplicates'`. All four are
  created while the app starts, so none of the names is free for another script
  to take with rules of its own. This is a
  second line behind the escaping described under "Message rendering": markup
  that reached a sink outside those policies, from the app or from a
  dependency, would be refused by the browser. What each policy does
  (`web/src/shared/lib/trustedTypes.ts`):
  - `mnema-markdown` is the Markdown renderer itself: its only rule runs
    `renderMarkdown`, so a value of this policy is always escaped renderer
    output. The one `v-html` takes it.
  - `mnema-script-url` makes the addresses of the app's own worker scripts
    (the media frame worker, the noise filter worker, `/sw.js`): it accepts
    only `/sw.js` and files under the build's asset prefix (`/assets/`) on the
    app's own origin, and refuses another origin, `data:` and every other
    path, the API and uploads included. The one `blob:` it accepts is the
    single copy `trustedTypes.ts` itself builds from the bytes it fetched for
    an own-origin asset under `/assets/` (status 200, no redirect, JavaScript
    content type, bounded by a timeout), so a later deploy cannot take the
    media frame worker away from a page that is still open; no caller can
    register an address, and replacing or failing that copy revokes and
    forgets the previous blob. Every other blob is refused.
  - `mnema-emoji-picker` covers the static templates of `emoji-picker-element`
    (a third build patch); what the picker shows is bound through the DOM, never
    as markup. The app creates it at start-up and the patched picker, which is
    loaded on first use, takes its templates through that instance.
  - `vue` is Vue's own policy, for the static markup its template compiler
    hoists and for `v-html`. It passes text through unchanged, so Trusted Types
    do not replace the lint rules: `vue/no-v-html` (an error everywhere but
    `MarkdownContent`) keeps a second `v-html` out, and a restricted-syntax rule
    (`web/eslint.config.ts`) refuses the other ways to write an HTML string, a
    bound `innerHTML` or `outerHTML` prop, `h()` with one, and an assignment to
    either.

  Limits: a browser without Trusted Types ignores both directives and behaves
  as before. The API reference (`/api/docs`, only with `API_DOCS_ENABLED`) keeps
  the policy without these two directives, because the bundled Swagger UI
  writes its sanitized HTML as plain strings. The desktop shells apply their
  own copy of the policy, which does not carry the directives yet.
- **Message rendering.** Markdown is parsed into a tree of plain nodes
  (`web/src/shared/lib/markdown/`) and only one module turns that tree into HTML: every
  string is escaped, tags come from a fixed table, and generated elements (mention
  pills, future custom emoji) pass an attribute allowlist with a pattern per
  attribute (an image source must be a same-origin path). Links are limited to
  `http`, `https` and `mailto`; a link whose text does not name its destination
  asks before it opens, however it is activated. Code is highlighted by
  highlight.js in its core build with a fixed language list and no
  auto-detection; its HTML output is re-tokenised and only
  `<span class="hljs-…">` pairs survive (anything else, or unbalanced markup,
  falls back to the escaped code), and large blocks are not highlighted.
  Parsing is a hand-written scanner with bounded nesting and a size limit, with
  tests for hostile input; there is no regular-expression backtracking on user
  text. The only `v-html` sink is `MarkdownContent`.
- **Installable app and service worker.** The web app ships a manifest and a
  small service worker (`/sw.js`, same origin, so it fits the CSP unchanged:
  `script-src 'self'`, `worker-src 'self'`). It keeps the app shell (the page
  and its hashed assets, icons) for offline starts and answers nothing else:
  it never touches `/api/`, other origins or non-GET requests, so no message,
  profile, media or session data is ever stored by it. Both files are served
  with `Cache-Control: no-cache`, so a deploy reaches installed apps on the next
  start. The desktop client never registers it.
- **Web Push.** Pushes are encrypted for the receiving browser (RFC 8291,
  `aes128gcm`) and signed with the server's VAPID key (RFC 8292), so the push
  service (Google, Mozilla, Apple, Microsoft) cannot read them; they carry the
  channel name and sender and, unless the member or `PUSH_PREVIEWS=off` says
  otherwise, the first 140 characters of the message. Recipients are decided on
  the server when a message is sent: the author never, never a member who
  blocked the author, a thread reply only to the thread's followers (unless the
  member is addressed), only members who may
  view the channel in the current permission snapshot (a failed snapshot sends
  nothing), with the member's effective notification level, mutes and Do Not
  Disturb applied. The VAPID private key lives in the database (`push_vapid`),
  is never logged or returned, and is created on first start. A subscription
  endpoint is member-supplied, so it is treated like an outgoing webhook URL
  but stricter: https on port 443 only, no literal private address at
  registration, and at every send the same resolve-vet-connect guard
  (`internal/ssrf`) with no allowlist, no redirects and no response shown, so
  the server cannot be used as a request proxy or to scan the network. Failed
  or gone subscriptions are removed; a browser signing out ends its own without
  needing the server, and
  registering a browser under another account moves it, so the next person on a
  shared browser is not sent the previous account's messages. A device is
  bound to the session that registered it: once that session is signed out,
  expired or revoked (password change or reset, "log out everywhere", admin
  revoke, disabled account: the user's `token_version` moves on), the device is
  no longer sent anything, checked on every send, and removed within a minute.
  Every push names the account it is for, and the service worker shows it only
  while that account is signed in in the browser (the page notes who is, also
  when a sign-out does not reach the server); otherwise nothing of it is shown.
  A sign-out the server did not hear of is made up for before the page lets
  anybody in again and before the next sign-in in that browser.
  Push comes back by itself only for the same account on a browser where it had
  push on, after it signed in or changed its password there or when the browser
  lost its subscription. At most 10 devices per account; registering and testing are rate limited.
- **Custom emoji.** An uploaded emoji is never stored as sent: the server sniffs
  PNG, GIF or WebP by content, refuses SVG, JPEG and animated WebP, bounds the
  canvas (1024 px) and the pixel budget of an animation (canvas times frames)
  before decoding, redraws every frame at most 128 x 128 and writes a new
  PNG or GIF, so metadata, trailing bytes and polyglot payloads cannot survive
  (256 KiB limit before and after). The images are served to signed-in members
  from the app's own origin with their stored type, `nosniff` and a sandbox CSP.
  Only the Owner and holders of *Manage emoji* can change them; every change is
  in the audit log.
- **Profile pictures.** Avatars and banners are never stored as uploaded: the
  server decodes them, crops (square, or 3:1 for a banner), shrinks (512x512,
  or 1500x500) and writes a new file, so EXIF (GPS position, camera model),
  XMP, trailing bytes and polyglot payloads cannot survive. Animations stay
  within a pixel and frame budget before any frame is decoded. Avatars stored
  before 1.1 were redrawn by a one-time background job after the update
  ([upgrade notes](doc/upgrade.md#10x--110)).
- **Metadata of picture attachments.** A JPEG, PNG or WebP sent as an
  attachment (by a member, a bot or a webhook) is stored without its metadata;
  nobody who downloads it gets the GPS position, camera model or comments of
  the original. The picture is not decoded or re-encoded: the server walks the
  file's structure and keeps what draws the picture, so the image data, the
  colour information (ICC profile, gamma) and the frames of an animation are
  the bytes that were sent. What stays is an allow-list in all three formats:
  an application segment or chunk the server does not know is removed,
  whatever it is called.
  - **JPEG.** Of the application segments only the JFIF header (without the
    thumbnail it may carry), the ICC profile and Adobe's colour transform
    stay. Everything else goes: EXIF and XMP, JFXX thumbnails, multi-picture
    (MPF) and FlashPix data, IPTC and Photoshop blocks, content credentials
    (C2PA), vendor blocks and comments, before the image data and between
    the scans of a progressive file. So do bytes that sit between the
    segments without being part of one, and segments under a marker no
    decoder draws from (reserved markers, JPEG extensions).
  - **PNG.** The image chunks (`IHDR`, `PLTE`, `IDAT`, `IEND`), transparency
    and colour (`tRNS`, `cHRM`, `gAMA`, `iCCP`, `sBIT`, `sRGB`, `cICP`,
    `mDCV`, `cLLI`, `bKGD`, `hIST`, `pHYs`, `sPLT`) and the animation chunks
    (`acTL`, `fcTL`, `fdAT`) stay. Every other chunk goes: `eXIf`, `tEXt`,
    `iTXt` (XMP), `zTXt`, `tIME`, content credentials (`caBX`), the private
    chunks of editors and any chunk under an unknown name.
  - **WebP.** The image chunks (`VP8 `, `VP8L`, `ALPH`), the extended header
    (`VP8X`), the animation (`ANIM`, `ANMF`) and the colour profile (`ICCP`)
    stay. Every other chunk goes: `EXIF`, `XMP `, content credentials and
    any chunk under an unknown name. The header's flags and length are
    corrected to match. Inside an animation frame only the frame's picture
    stays; any other chunk there is overwritten with zero bytes.
  - **The file ends with the picture.** What follows the JPEG end marker, the
    PNG end chunk or the WebP container is not stored: a second picture, the
    video of a motion photo, the gain map of an HDR photo (it is shown in
    standard range), an archive or anything else appended to the file.
  - **The orientation is kept**, as an EXIF record that holds that one tag,
    so a photo is shown the way it was sent. Only the first EXIF record of a
    file counts, as for a viewer, also when it is empty or cannot be read.
  - **Sizes.** The stored file is never larger than the upload. The upload
    limit applies to the file as sent; the size that is recorded, served and
    counted against the quotas is the stored one.

  The Owner can switch the removal off (admin System tab, **Upload size**);
  it is on by default. What it does not do:
  - Other types pass byte for byte: GIF (comments, XMP), video and audio (an
    MP4 can carry a position), PDF, SVG, documents and archives keep what
    they hold.
  - A WebP of more than 64 KiB is read into a buffer of 5 MiB to be
    rewritten, whatever its size, so each such upload holds that much memory
    while it runs. A WebP larger than 5 MiB is not rewritten in memory: a chunk that has to
    go is overwritten with zero bytes in place and renamed `JUNK`, so the
    file keeps its length. Where its header announces EXIF, the first EXIF
    chunk stays and holds the orientation only (an empty record or zero
    bytes where the chunk is too short for the tag); a header that announces
    EXIF in a file without such a chunk keeps the flag.
  - The orientation of a WebP is kept where the file can announce it: with
    an extended header (`VP8X`) in a file up to 5 MiB, and in a larger file
    only when that header already announces EXIF. A WebP without the
    extended header loses it and is shown as its image data lies. The
    orientation is looked for in the first 64 KiB of the first EXIF record.
  - What the picture needs comes from the kept parts only. A colour space
    named in EXIF alone (a camera's Adobe RGB JPEG without an ICC profile)
    is lost, and the picture is then shown as sRGB.
  - It removes labelled metadata, nothing else. Unlike a profile picture, an
    attachment is not redrawn: what is hidden in the image data or a
    watermark stays. The kept parts are not examined either: a colour
    profile is stored whole (its description and copyright tags are free
    text), and so are the seven bytes of Adobe's segment a decoder does not
    read, and the table and frame segments of a JPEG.
  - Files stored before this version, or while the removal was switched off,
    are not touched afterwards.
- **Uploads.** File types are detected by content sniffing, not by the
  client-supplied name or MIME type. Risky types (HTML, SVG, scripts, unknown
  binaries, ...) are only ever served as downloads, never rendered inline. Media is
  served only to authenticated users, through the app, not directly from S3.
  File names lose path parts, control characters and invisible or
  bidirectional format characters (so `invoice<RLO>fdp.exe` cannot pose as a
  PDF); webhook, bot and username-override names get the same treatment.
  Storage is bounded: each account (member, bot, webhook) may upload
  `UPLOAD_QUOTA_MB_PER_DAY` (default 2048) in any rolling 24 hours, deleted
  files and large uploads that broke off included, and uploads pause when `MEDIA_MAX_TOTAL_MB` (default off) is
  reached or the volume at `MEDIA_DISK_PATH` has less than `MEDIA_MIN_FREE_MB`
  (default 1024) free.
- **Abuse protection.** Per-client rate limiting (a signed-in member has 600
  writes and 3000 reads a minute, and narrower budgets on the routes that cost
  more: posting messages 120, link cards 120 and uploads 60 a minute), a bound on
  the uploads and large JSON bodies in flight at the same time (per account or
  address and in total, so slow senders cannot fill the memory), plus an escalating login
  lockout per client address and username after repeated failures (1, 5, then
  30 minutes; the tier is forgotten after an hour without failures). A device
  with a valid known-device cookie for the account (see below) counts its
  failures under a key of its own, so somebody guessing from the same address
  (a shared NAT or /64) cannot lock the owner's own browsers out. A much
  higher per-account cap guards against guessing from many addresses: once it
  trips, devices that signed in to that account before (a signed HttpOnly
  cookie set at login, valid 90 days from the last sign-in on that device and
  cleared when the device signs out, an HMAC under a key derived from the
  session secret, bound to the user id and the account's token_version, so it survives restarts
  and address changes but not a password change or reset, "log out
  everywhere", an administrator revoking sessions or disabling the account) are checked as
  usual, while every other device gets about one password check per minute per
  client address and about ten per minute for the whole account, and is answered
  429 otherwise; refused attempts are not charged to the shared ceiling, so one
  hostile address cannot use up the budget a legitimate new device needs and a
  distributed guesser learns next to nothing. (An attacker with as many distinct
  client addresses as the ceiling allows can still crowd out new-device sign-ins
  for the 15 minutes of the cap; the owner's known devices and `mnema-talk
  unlock` are unaffected.) Wrong
  guesses count triple against their address. The cap lasts at most 15
  minutes, and a restart clears all lockouts (they are held in memory). Password
  hashing for login, registration, re-authentication and password changes
  shares one concurrency limit; unauthenticated work (login, registration)
  waits at most two seconds for a slot, with a bounded queue and cancellation
  when the client disconnects, and otherwise answers 503 with `Retry-After`, so
  a flood of attempts neither starves the server nor piles up goroutines. Passwords need at least 10 characters, 14 for the Owner account.
  Rate-limit and lockout keys treat an IPv6 /64 as one client. Login attempts
  with a username that cannot exist are rejected before they are tracked, and
  limiter memory is capped. Invite codes are checked before any password
  hashing.
- **Client addresses.** Client IPs are taken from `X-Forwarded-For` (every
  header line, right-most untrusted hop) only when the request comes from
  loopback or `TRUSTED_PROXY_CIDRS`. The compose file trusts only loopback
  and publishes the app port on `127.0.0.1` by default. List your reverse
  proxy's address, not a whole private range: anyone who can connect from a
  trusted range can set their own `X-Forwarded-For` and evade the per-client
  limits. Production and staging refuse to start when a range is wider than
  an IPv4 `/24` or an IPv6 `/64` and the listener is not loopback; other
  environments log a warning. `APP_ENV=development` only
  listens on loopback, since it logs the generated admin password.
- **Voice and screenshare.** The SFU transport is DTLS-SRTP. Microphone, camera,
  screen video and screen-audio payloads are encrypted in the browser with
  keys derived from an MLS group, so an honest SFU, and anyone who only sees
  or stores the forwarded RTP, cannot read them. A browser that cannot seal a
  track does not send it. The server puts the changes of the group in order, but
  never gets a key ([doc/talk-lead.md](doc/talk-lead.md) has the rules, messages
  and limits). This is not protection against an active or
  compromised server: the server serves the web app's code, passes on the MLS
  messages, says who is in the Talk and stamps each sender, and
  credentials are self-asserted user ids. Such a server can add a member, put a
  leaf of its own in the place of a present member's, or part a call into two
  groups, and obtain the keys. It can also stop a call by dropping messages. The
  connection details show a safety code for the current key epoch (derived from the
  MLS epoch authenticator) and who holds its keys.
  Members who compare it in person or over a channel they trust notice an
  added member, a swapped leaf or a split call; this cannot help against a
  server that also serves a modified web app. Every sealed frame is signed
  with its sender's MLS leaf key (Ed25519) and checked against the publisher
  the line belongs to, so neither the server nor another member can pass off
  media as someone else's. A group state in which one id holds two leaves is
  refused. Each sending transform numbers its frames, and a receiver opens a frame
  only once (64-frame window per stream, see below for streams and layers).
  **What a member can do.** A member of the call is inside the trust
  boundary for the media it can read, but the rules limit what it can do to the
  others. The group has one line of states: the server takes a change (a commit)
  only if it starts from the current state, so there is never a second group beside
  the first. One member, the lead, makes the commits at once. What it has not done
  after 5 seconds any other member may do, so a lead that hangs, or does nothing on
  purpose, cannot hold up the rest. The server does not look into a commit. Every
  member does, and follows it only if it is signed by the member the server names,
  lets in, takes out and renews exactly whom the server was told, uses the very
  key packages the server had passed on, brings in no key that was seen before,
  changes nobody else's leaf, and leads to the state the server names. A key package or
  a leaf is used only if its keys are in the form of RFC 7748 and RFC 8032 and not of
  small order, so that every browser judges them alike, and if it takes no more than
  640 bytes (`groupUsable.ts`): no member lets in a package or takes up a renewal that
  is not like this, or follows a commit that brings one. Whoever cannot
  follow says so and asks to be let in again, and the maker of the commit loses the
  lead. So another member cannot take out a member who is there, cannot give an id a
  second leaf, and cannot lead a newcomer into a group of its own unnoticed. The server
  also refuses the removal of a member that gave a sign of life in the last 19.5
  minutes. What is left: one hostile member can make the others wait for seconds at a
  time and cause new keys more often, and two who help each other can keep somebody
  else from being let in until a moderator removes one of them. They hear nothing they
  could not hear anyway. A kick or a ban ends the seat and the media connection
  at once.
  **Key lifetime.** Whenever somebody comes in or leaves, everybody gets a new key.
  Besides that every member, the lead included, renews its own key 30 minutes after
  the last time, plus or minus a random two minutes, and each renewal is a new key for
  everybody. Pages look at their clocks every 30 seconds, so while the lead is
  awake a key is in use for at most 32.5 minutes. No page sends under the same key for
  more than 40 minutes, whatever the lead or the server does (next paragraph). What an
  attacker copied from a member's page is useless once that member has renewed its key.
  A state that was left still opens frames for 30 seconds, so that nobody hears a
  gap; then its key is deleted, and nothing sealed or signed under it opens. A member who was taken
  out could therefore still inject frames for those 30 seconds, but has no media
  connection to do it with. After a commit that takes somebody out, a page seals under
  the new key at once; after any other it goes on under the old one for 1.5 seconds,
  until the others have the new one.
  **Every page judges for itself.** A page does not rely on the server's word about who
  could listen. By its own clock it stops sending, and tells its member why, when
  somebody in its group was not connected for 80 seconds in total, when no
  heartbeat proves that a member was there in the last 45 minutes, when its own key is
  older than 40 minutes or another's older than 75, or when it has heard nothing from the server
  for 20 seconds. The server's list can only make this stricter. A server that
  holds back a member's heartbeats from the first one on can stretch the 45 minutes to
  about 95. The part that seals gets leave for at most 10 seconds at a time, so
  a page that is frozen stops as well.
  **When a connection drops.** The page goes on sending for those 20 seconds under the
  key it has, so that a short drop is not heard. Who left in that time could still
  open these frames if somebody passed them on; an honest server does not. Whoever was
  away for more than 15 seconds in total comes back with a new leaf.
  **Silence.** Listening members send no media, so every member signs a 78-byte
  heartbeat (group, id, epoch, increasing time) with its leaf key about every 5
  minutes. An older copy, or one signed by another leaf, counts for nothing. A member that
  was not heard for 20 minutes is taken out by the others, each by its own clock, and
  let in again when it returns. The server can withhold heartbeats to get a member
  taken out; that is the denial of service it already has by dropping messages.
  **Restart of the server.** No group survives it. The first member back founds a new
  one with new keys, so whoever left or was banned meanwhile is not in it.
  **Layers of a screen share.** A screen share may go out as up to three
  encodings (layers), each on a sending line of its own and so each sealed by
  its own transform, and the SFU hands a viewer one layer at a time, switching
  at a keyframe. Nothing about the sealing changes. Every frame's AES-GCM
  nonce is 96 fresh random bits from the browser (never derived from the layer,
  stream or counter), so layers add no way to repeat a nonce under the epoch
  key; in the worst case (a 4K share at 60 FPS in three layers, 100 members)
  about 2^26 frames are sealed per key in the 40 minutes it can be used at most, about 2^29
  with eight H.264 slices per frame, below the 2^32 invocations NIST SP
  800-38D allows for random 96-bit nonces under one key. A member who is alone in a
  Talk renews its key as well. The tests seal thousands of frames across layers and check that
  every nonce is a distinct draw. Each layer's transform starts a stream of its
  own whose ID carries the layer in its low two bits, so two layers of a share
  never share a stream, whatever the random rest of the ID is; the counter,
  the stream and the epoch are authenticated and signed with the frame. The
  receiver's replay window is per (epoch, stream), so when the SFU switches a
  viewer from one layer to another, or back, the counters of the other layers
  (which kept counting while not forwarded) never look like replays of each
  other and nothing is opened twice. A sender may have up to 256 live streams per
  epoch (a share takes three, each reconnect re-arms all of its lines). When
  they are used up, streams silent for more than a minute are retired to their
  highest counter (up to 1024 retired per epoch): a retired stream ID reopens
  only for a counter above that, and then treats everything below as seen, so
  no unit it opened can open again. If none is idle or the retired list is
  full, new streams are refused until the next epoch; nothing is ever evicted
  without keeping its high-water counter. The SFU reads only
  what the transform leaves readable (the RTP descriptor, the VP8 frame tag,
  H.264 NAL types) to find keyframes and renumber packets; it never decodes or
  alters sealed bytes. Which layers exist, which one a viewer receives and
  which a sender is asked to encode are metadata the server sees, like frame
  sizes. A viewer can only change its own layer, a sender only declares its
  own share, and a sender is asked to encode at most its three layers.
  The server also sees the declared size and frame rate of each layer, each
  viewer's quality choice and the layer each viewer receives. For viewers on
  Auto it also keeps a bandwidth estimate of each connection (Google
  Congestion Control over the browser's transport-wide feedback, nothing but
  packet sizes and arrival times) and the bitrate of each layer; neither
  leaves the server. A layer stream
  the receiver has not seen yet starts a fresh replay window, so an active or
  compromised SFU can feed a viewer old recorded frames of a layer it has not
  received yet (previously the same was true for newly joined viewers); this
  falls under the active-server limits above, not under an honest SFU.
  **The line is part of the frame (version 3).** A sealed unit names the line
  it was made for (microphone, camera, screen, screen audio, and a screen's
  layer) in one byte that is part of both the AES-GCM AAD and the signed
  bytes, under its own signature domain. A receiver knows what a line carries
  (the SFU names the stream; each receiving transform is armed with it) and
  opens a unit only if it names that source; a screen unit must also carry
  the layer its stream was made for. An active SFU can therefore no longer
  move a unit from a sender's microphone line to its screen audio, from
  its camera to its screen, or relabel one layer as another: the unit stays
  sealed and signed but does not open. Only the sender's own MLS leaf key
  can sign for a line. The replay windows, stream retirement, nonces and key
  lifecycle are unchanged.
  **One format, one protocol.** A sender seals format 3 and a receiver opens
  nothing else, so there is nothing to downgrade to. Older pages (before 3.4) cannot
  take part in a Talk: the server turns them away at the join, and the page asks
  to be loaded again. A page also leaves a server that does not know the group's
  messages. The server cannot check the format of the media it relays; the receiving
  pages do.
  Video stays decodable by the
  browser's packetizer, so the codec headers it parses (H.264 parameter sets
  and slice headers, the VP8 payload header) are readable but authenticated;
  only VP8 and H.264 are negotiated while media is sealed (Firefox prefers VP8,
  because its H.264 encoder is an optional download). A browser that cannot seal
  (no `RTCRtpScriptTransform` or no Ed25519 in WebCrypto) is refused at the
  join, before any device is requested: there is no unsealed fallback in any
  engine. Metadata (who speaks
  when, frame sizes, timing) is visible to the server. Text messages and
  attachments stay readable by the server. **Desktop client.** The desktop
  client does not run the server's JavaScript. It runs a signed bundle of the
  web app that it verifies (Ed25519, a key pinned in the client; built into
  the installer or downloaded from this repository's GitHub releases; refused
  below a signed security floor, or below any bundle version it already
  verified for the server's contract), and reaches the instance only through its own
  proxy, which keeps the session cookie out of the page and hands over anything
  that could render as a document as a download. The desktop shells apply the
  strict web CSP (`style-src 'self'; style-src-attr 'none'`) only for web
  bundles >= 1.1.0; older bundles keep the old policy. Each server runs in an
  isolated browser storage; old desktop storage from before multi-server support
  is wiped once and never handed to a server. An active or compromised
  server therefore cannot inject or replace code in the desktop client; it can
  still do everything else described above (metadata, membership assertions,
  steering newcomers, denial of service, hostile data). Whoever holds the
  bundle signing key, which is not on any server, can still ship a malicious
  app, and the desktop installers are unsigned at the operating-system level (no Authenticode on Windows, no notarization on macOS, no package signature on Linux; a known gap: it needs code-signing certificates that must be bought; the `SHA256SUMS` file in the same release detects a damaged download but is no proof of origin, because whoever can replace the ZIP can replace the checksums). **Desktop self-update.** The client replaces itself through the official Tauri
  updater: the installer runs only if its minisign signature verifies against a
  public key pinned in the client (not the bundle key), the signed version equals the
  announced one, the version is newer than the installed one, and the download is HTTPS from
  github.com. The private key lives in a protected GitHub environment (tags
  `v*` only) and an offline backup. Rotation: ship a release that pins the new
  key, signed with the old key. A leaked CI key (bundle or updater) is revoked
  remotely by a statement signed with an offline root key (`desktop-trust/`, see
  the desktop doc); a client that missed a release needs a manual install. Whoever holds that key can ship
  malicious code to every installed client. Browsers are
  unchanged: the server serves the code. See
  [doc/desktop-trusted-client.md](doc/desktop-trusted-client.md). Sealed media
  in the desktop client is not yet qualified on real Windows hardware.
- **Data retention.** Nothing is deleted automatically by default
  (`MEDIA_RETENTION_DAYS=0`). Operators who enable pruning must say so in their
  privacy notice.
- **Moderation.** Timeouts, bans and kicks need their own permissions and a
  higher role than the member; the Owner cannot be targeted. A kick signs the
  member out everywhere and drops them from their Talk; they can sign in again. A timeout is applied in
  the permission snapshot, so REST, the WebSocket hub and the SFU all honour it
  and overwrites cannot undo it. A ban is a separate state from a disabled
  account and is checked wherever an account may act (sign-in, sessions,
  WebSockets). The checks and the writes happen in one
  transaction under the permission lock. Slow mode is enforced in the message
  insert's transaction. See doc/moderation.md.
- **Audit log.** Administrative actions (roles, permissions, channels,
  invites, members, webhooks, settings, updates) and, in later entries,
  moderation actions, logins, Talk joins and leaves and message deletions and
  edits are recorded in an append-only table (doc/moderation.md). It never
  stores passwords, tokens, secrets, hashes, invite codes or session ids, and
  strips credentials and queries from URLs. It **does** keep the text of
  deleted and edited messages and a history of who was in which Talk when, so
  operators must name it in their privacy notice. Only the Owner and holders
  of *View audit log* can read it; the database refuses updates, and nothing
  is deleted unless `AUDIT_RETENTION_DAYS` is set (default `0`: keep forever).
- **Edit history.** Each edit keeps the text it replaced (at most 50 versions
  per message, `message_edits`). Only holders of *Manage messages* in the
  channel and the Owner can read it (`GET .../messages/{id}/edits`, checked
  against the live permission snapshot, rate limited per member); it is not in
  message lists, events, search, push or webhook payloads. The author's own
  data export includes their earlier versions and nobody else's. It goes with
  the message and with the author's account, and `EDIT_HISTORY_RETENTION_DAYS`
  can expire it. The audit log's `message.edit` entry is a separate record
  (see above). doc/moderation.md#edit-history.
- **Link previews.** Previews use the same address list as outgoing webhooks
  (`internal/ssrf`: metadata, IPv4-compatible, IPv4-translated, discard-only,
  multicast, private, NAT64 and similar ranges are refused after DNS
  resolution, also on redirects). A fetch lasts at most 6 s in total; a host
  that runs into that deadline is not fetched again for 5 minutes, and one
  member holds at most two fetches at a time.
- **Link previews and video playback.** A card is built from what the page
  says about itself: Open Graph and Twitter card tags, the plain description,
  the theme colour and, where a page advertises one, its oEmbed endpoint (JSON
  only; the endpoint's HTML snippet is never read, let alone rendered). Every
  extra fetch (oEmbed, the Steam store API for price and recommendations) goes
  through the same SSRF-guarded client with the same size, time and
  concurrency limits, and results are cached per link (6 hours, failures 5
  minutes). YouTube and Vimeo links ask the provider's oEmbed endpoint first,
  so a consent page in front of the watch page cannot empty the card. All text
  is plain data that the client escapes; colours and links are validated
  again in the browser, and images always load through the same-origin image
  proxy. **Playback** is opt-in per click: a card shows only the thumbnail until
  a member presses play, and nothing from YouTube or Vimeo is requested before.
  The player address is built by the server from the video id in the posted
  link, for exactly two hosts, `www.youtube-nocookie.com/embed/ID` and
  `player.vimeo.com/video/ID?dnt=1`, and checked again by the client against
  the same patterns; an address that a fetched page suggests never becomes a
  frame. The iframe is sandboxed (`allow-scripts allow-same-origin
  allow-presentation allow-popups allow-popups-to-escape-sandbox`: no top
  navigation, no forms, no downloads) and delegates only autoplay, encrypted
  media, picture-in-picture and fullscreen, never camera, microphone or
  location. The web app's CSP gained one directive for this,
  `frame-src https://www.youtube-nocookie.com https://player.vimeo.com`;
  `frame-ancestors 'none'`, `default-src 'self'` and the rest are unchanged.
  Pressing play tells the provider the member's IP address, and the frame is
  loaded with `referrerpolicy="strict-origin-when-cross-origin"` (the page's
  own `no-referrer` would make YouTube refuse the player), so the provider
  sees this server's origin, not the path. The desktop clients keep their
  policy as it is, without `frame-src`: their pages never reach the network
  themselves (see doc/desktop-trusted-client.md), so there the card shows the
  thumbnail, and pressing play opens the link in the system browser. A
  link written as `<https://…>` gets no card at all. The public pages of this
  server (the root and `/invite/CODE`) carry Open Graph tags for messengers:
  the community name, for a working invite the welcome text cut to 200
  characters as plain text, and the Mnema icon (the community icon, once the
  Owner set one), all HTML-escaped; an unusable
  code, or a caller over the invite preview limit, gets the generic page.
  Invite pages ask for `noindex`.
- **Outbound connections.** Besides link previews (`LINK_PREVIEWS_ENABLED`),
  the STUN lookup of its own public address (`WEBRTC_AUTO_ANNOUNCE`), the NTP
  clock check (`CLOCK_CHECK_ENABLED`) and what an operator or member turns on
  (mail, Web Push, outgoing webhooks, the template import; all listed in
  [doc/ports.md](doc/ports.md#outbound-connections)), the server only asks GitHub for the latest release
  (`UPDATE_CHECK_ENABLED`, default on): an unauthenticated `GET` to
  `api.github.com/repos/mnema-xyz/talk/releases/latest` every 30 minutes
  with `If-None-Match`, a 10 s timeout, a 1 MiB response cap, redirects only
  to the same host, and a pause when GitHub answers 403/429. Only
  `tag_name`, `html_url` (accepted only for this repository's release pages),
  `published_at` and `body` are read; the body is shown to admins as plain
  text, never as HTML. No user data is sent; the privacy policy names the
  connection while it is on. `UPDATE_CHECK_ENABLED=false` makes no request.
- **Secrets.** All secrets come from environment variables. The repository is
  public and contains placeholders only; CI and the pre-commit hook run gitleaks.

## Self-update sidecar

"Update now" in the admin console is optional and **off by default** (compose
profile `autoupdate`, `UPDATER_TOKEN`). How it is built and why:

- **The Docker socket is root on the host.** Whoever can talk to it can start
  a privileged container that mounts `/`. So the app container never gets the
  socket or any other Docker API access. Separate containers (below) hold it,
  and only when the operator opts in.
- **Two containers.** The *updater* (`cmd/updater`, started from the app
  image with another entrypoint) decides: it verifies the new image (below),
  pulls it and moves the local tag. The *recreator* (`nickfedor/watchtower`,
  the maintained fork of the archived containrrr/watchtower, pinned by version
  and digest, `WATCHTOWER_NO_PULL`) only restarts the app from the local image;
  it never fetches anything and has no network route out.
- **What they may do.** Both only touch containers carrying the labels
  `com.centurylinklabs.watchtower.enable=true` and `...scope=mnema-talk`,
  which in `docker-compose.yml` is the app alone (not PostgreSQL, SeaweedFS,
  coturn, themselves or anything else on the host). They update the image tag
  the app already runs and recreate the container with the same
  configuration; they cannot be told to run another image, and the updater
  refuses any image outside the configured release repository.
- **When it acts.** Never on a schedule (`WATCHTOWER_HTTP_API_PERIODIC_POLLS=false`):
  only on `POST /v1/update` with `Authorization: Bearer <UPDATER_TOKEN>`.
- **Who can reach it.** No published port. The updater is attached to the
  `internal` network `mnema-updater`, which it shares with the app and
  nothing else, to an `internal` network shared with the recreator only, and
  to `mnema-updater-egress`, its only way out (image registry and Sigstore).
  The recreator has no route out. Both run read-only, with all capabilities
  dropped, `no-new-privileges`, and memory and PID limits.
- **Token.** `UPDATER_TOKEN` is shared by app and updater through `.env`
  only, must have at least 32 characters (`openssl rand -hex 32`), is
  rejected if it is a public example value, never appears in API responses
  or logs, and is only ever sent to `UPDATER_URL` (redirects are not
  followed). Without it the app offers no button and makes no call. Rotate it
  by changing `.env` and running
  `docker compose --profile autoupdate up -d`.
- **Who can trigger it.** `POST /api/admin/system/update` is Owner-only (the
  whole System area is; no role grants it) and behind the same-origin CSRF
  check like every admin route. It asks for the Owner's current password again
  (bcrypt; 5 wrong passwords lock it together
  with password changes), runs at most once every 5 minutes, only while the
  update check knows a newer release and only for exactly that version, and
  is audit-logged (`"audit":"self_update"`, admin id, versions, client
  address) whether it succeeds or not. A stolen Owner session therefore cannot
  update without the password, and even then can only restart the app on the
  image tag the operator configured.
- **Residual risk.** A compromised updater or recreator image, or anyone who
  obtains both the token and a foothold on the `mnema-updater` network, could
  have containers in scope recreated; anyone who compromises either container
  has root on the host (both hold the Docker socket; the updater, which also
  talks to the internet and parses registry and Sigstore data, is the larger
  surface of the two). Leave the profile off if you update by hand anyway.
- **Image verification (SUP-05, since 1.1).** Before anything is pulled or
  restarted the updater resolves the tag the app runs to one digest and checks
  that digest, and only that one:
  - the keyless cosign signature that `release.yml` stores next to the image
    (a Sigstore bundle with the Fulcio certificate, the Rekor entry and an
    RFC 3161 timestamp, checked offline against the Sigstore trusted root,
    fetched through TUF) was made by this repository's release workflow:
    issuer `https://token.actions.githubusercontent.com`, subject exactly
    `https://github.com/mnema-xyz/talk/.github/workflows/release.yml@refs/heads/main`
    (the repository's name in the mnema-xyz organization) or, for releases
    from before the repository moved there (up to 3.2.1), `https://github.com/msch128/mnema-talk/.github/workflows/release.yml@refs/heads/main`;
  - the BuildKit SLSA v1 provenance exists for every platform image, names that
    image as its subject, and records a GitHub Actions run and source
    repository of this project, **of the same owner as the signature** (an
    msch128 signature never vouches for mnema-xyz provenance, nor the reverse). BuildKit does not sign it; it is covered by
    the signature because the signed index lists it by digest;
  - **the release is the one that was asked for, and a newer one.** A valid
    signature says who built an image, not which release it is, so a tag that
    is moved back (or a registry mix-up) could offer an older, signed, known-
    vulnerable release. The release version recorded in the signed provenance
    must equal the version the admin confirmed (the app sends it with the
    request) and be strictly newer than the version the running container
    reports; an unknown version on either side is refused, so there is no
    downgrade through "Update now".
  Only then it pulls `repository@digest` (the Docker daemon re-checks the
  content hash), points the local tag at it and lets the recreator restart
  the app from the local image without pulling, so the bytes that run are the
  bytes that were verified and a tag that moves meanwhile changes nothing.
  The check **fails closed**: an unsigned, wrongly signed or tampered image,
  missing or foreign provenance, an image of another repository, or a registry
  or Sigstore that cannot be reached all end with HTTP 422 or 502, no pull,
  no restart and an error in the updater's log. The admin who pressed
  "Update now" sees that the update was refused and that nothing changed, and
  the app logs `SELF-UPDATE REFUSED` with the audit fields. The identity is
  pinned in the code and cannot be changed from the admin console; a fork that
  publishes its own images sets `UPDATER_IMAGE_REPOSITORY`,
  `UPDATER_CERT_IDENTITY_REGEXP` (anchored) and `UPDATER_SOURCE_URL`
  ([doc/operations.md](doc/operations.md#verifying-a-release-image)).
  What it does not give: the signature proves that this workflow built the
  digest, not that the code in it is free of bugs; Sigstore's public-good
  instance and the registry are trusted; the image that is already running is
  not re-checked; and images released before signing was added carry no
  signature, so "Update now" refuses them (update by hand). A digest-pinned
  install is excluded from "Update now" by design.
