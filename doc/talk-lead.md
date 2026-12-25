# The media group of a Talk, ordered by the server

The members of a Talk share one group (MLS, RFC 9420), and the keys for their sound
and pictures come from it. Every change of the group is a *commit*. It leads from
one *state* to the next, and whoever misses one hears nobody. So the server puts the
commits in one order. It never gets a key, so an honest server cannot open sound or
pictures. The commits themselves are signed but not encrypted: the server could read
who is let in and who is removed, which it knows anyway. It does not look into them.

"The lead" on this page is who makes the commits. It is not the leader of a
temporary Talk ([Talks](talks.md#leader)), and members never see it.

## The rules

1. **One line.** The server keeps the group's current state. It takes a commit
   only if it starts from there, and refuses any other by name. Everybody gets
   the taken commits in the same order. A state that was left never comes back.
2. **Members prove their state** with a one-way hash made only for this. The
   server never passes the proof on; it tells a hash of it, the *name*. Whoever
   was let in compares the name with its own state before it uses it.
3. **The lead** stays with the member that has it for as long as that member is on
   the line and answers its pings. Then the member seated longest that does both
   follows; while nobody does both, nobody leads. Only the lead commits. The others
   *propose* the renewal of their key. A member's key is renewed at most once a
   minute, because each renewal is a new key for everybody. Whoever comes back with
   the current state keeps its place in the queue. Everybody else who comes in goes
   to the end, and so does whoever says that it does not hold the state, which also
   costs the lead.
4. **After 5 seconds anybody on the line may.** Each piece of work has a clock of its
   own: a package that waits, a proposed renewal, the *old key* of a member that is
   not on the line any more, a member that was silent for too long or whose key is too
   old (rule 9). The first commit that is taken wins, and its sender leads from then
   on, with the old lead at the end of the queue. A clock runs on whatever is
   committed meanwhile, until its own work is done. With a new package it starts anew,
   so the lead has the first try with each, and nobody else may use a package that is
   younger, whatever other work the commit does. That of an old key runs on however
   often its member comes and goes, until the member is let in anew, taken out, or on
   the line again. An old key is taken out when its member left, when its connection
   dropped, or when it waits with a package nobody can use; else it goes with the next
   letting in. Whoever is connected with an old key and has not asked within 20 seconds
   is not waited for any longer. The pages wait a random moment longer, up to half a second and in a
   large Talk 0.02 seconds for each member, so that they do not all commit at once.
5. **A complaint** ("I cannot follow this commit") moves the lead and nothing
   else: the maker of the commit goes to the end of the queue, and the one who
   complains behind it. It counts only while the state that commit led to is the
   current one.
6. **What waits in vain.** A package that nobody used for 10 seconds is dropped,
   never the group for its sake. While others are let in it has longer, 20 seconds at most. How long a member has waited counts until it proves
   its state, not until a commit names it, also while it may not ask. The group is
   given up, and the next in the queue founds a new one, only if somebody waits and no
   connected member holds it (at once), none that answers its pings (5 s), only its
   maker (10 s), or if everybody but its maker complained (at once).
7. **Asking again** has a limit: every 3 seconds for a page; for a member, 4 at
   once and then one every 15 seconds. A complaint gives no try back. When the group
   is given up, everybody gets one, but nobody has more than 4.
8. **Every member judges its own tree by its own clock.** It stops sending, and
   says so, when a member of its tree was not connected for 80 seconds in total,
   when none of its heartbeats proves that one was there in the last 45 minutes,
   when its own key is older than 40 minutes or another's older than 75. A heartbeat
   proves only the beginning of its state, and nothing later than its sender's clock
   says, because the server may have kept it back. A server that does so from the
   first heartbeat of a member on can stretch the 45 minutes to about 95. So can one
   that keeps back a renewal: a renewal counts from when it is taken, because its member
   signed it. Else one with worthless heartbeats, which the server cannot tell from good
   ones, would silence all others.
   Being let in again starts none of these limits anew for a leaf it knew; leaving
   the Talk and joining again does. They count the time in which it is awake and
   sends: of a time in which nothing ran in the page, only the first 10 seconds. The server's list can only make this stricter. Whoever was away for 15
   seconds in total comes back with a new key. The server holds a page to that: it
   adds up how long a member of the group had no connection, also after it left,
   until the member is let in anew. After more than 15 seconds it takes neither a
   proof nor a commit of the state from it, and its package waits. Otherwise one page
   that drops again and again could silence all others.
   The permission to send also runs out by itself in the frame worker, so a
   frozen page stops too. The page renews it every 2 seconds for at most 10, never
   beyond the next of these limits, nor beyond 20 seconds after the last message of
   its own that the server answered. Until then a member whose connection dropped
   goes on sending in the state it holds, and when it needs a new key, until it has
   that. Meanwhile it counts everybody as not connected, unless the server says
   afterwards that they were. The price: who left in those 20 seconds could still
   listen, and who came in does not hear this member until it is back.
9. **Silence.** A member that was not heard for 20 minutes is removed, and each
   member judges that by its own ears. A heartbeat counts for any state since the
   listener came in, here dated to the end of that state. A page sends one every 5
   minutes, when somebody comes in, and after every reconnect. A member whose key was
   not renewed for 42 minutes is removed as well, however awake it is: pages renew theirs
   after half an hour and stop themselves after 40. It has to be less than 45, because
   the renewals may be all that shows that a member is there. The server counts from
   the commit that let the member in or renewed its key; its own commits do that too,
   unless they only let members in. A page complains about the removal of a member it
   heard lately only if it knows that the key is younger than 40 minutes, because it saw
   the member come in or renew it.
10. **A dropped connection** keeps its seat until 30 seconds after its last
    answered ping. A connection that gives no sign is closed after 60 seconds.
    Sound and pictures go over a connection of their own, which goes on for as
    long as the seat is held, also when it was silent for a moment. When nothing at
    all came over it for about 8 seconds, the page is gone, and it ends before the
    seat. A kick or a ban ends both at once.
11. **No group survives a restart of the server.** The first member back founds a
    new one.

**What the rules do not prevent.** One member alone cannot keep others out for long. Two
members of a Talk who help each other can: they can do the work in turn and let nobody
else in, until a moderator removes one of them. They hear nothing they could not hear
anyway.

## Guests

A guest came over a link, without an account. One person can bring ten of them, so
what takes two members who help each other must not become possible for one. Guests
hold the same keys as everybody else, but their seats count for less. The server
marks them (`guest` in a seat). In a Talk without guests nothing of this changes
anything, and so far nobody is a guest: no release lets one in yet.

- **The lead** (rule 3) goes to a guest only while no member can lead. It goes over to a
  member as soon as one has proved the state, and no work of a guest takes it from a
  member who can lead.
- **Turns** (rule 4). A guest who does not lead may do what has waited 10 seconds, 5
  more than for a member. So a package that nobody used waits 15 seconds instead of 10
  while a guest is on the line, or a guest would never have a turn.
- **Complaints** (rule 5) of a guest take only itself off the line. They move nobody, and
  never count towards giving up the group.
- **What waits in vain** (rule 6). For a member that waits and answers its pings only the
  members count: if no member who holds the state has given a sign for 5 seconds while it
  waits, or if for 10 seconds only one member has proved it, the group is given up. That
  costs the one who waits one of its tries (rule 7), on credit when it has none left, and
  it does not get it back like the others. So one member can bring it about 9 times in the
  first minute and 4 times a minute after that. For a guest that waits the group is never
  given up while a member who answers its pings holds it.
- **Asking again** (rule 7). The first try of a guest is its own, in each run and after
  a group was given up. All others come from one allowance for all guests of the same
  link: 4 at once and then one every 15 seconds.

What this does not prevent: guests of one link can keep a *guest* out while no member is
there, and so can a member. Whoever let the link out can close it.

## States, proofs and names

A state is known by three things:

- `run`: 16 random bytes the server draws for each Talk that opens. Nothing from
  before a restart carries the current one. A page that is told another run drops
  its state at once: the new group soon has the same numbers.
- `number`: counts the taken commits from 1. It goes on when a group is given up
  and is never given twice. `0` means that there is no group: whoever has a
  state drops it and may ask at once, and all proposals are void.
- `proof`: SHA-256 of `mnema-group-proof-v1` and the state's MLS epoch
  authenticator. Only its members can make it. It is not the safety code.

The `name` is the SHA-256 of `mnema-group-name-v1`, the run, the number (8 bytes,
big endian) and the proof. A package is named by its SHA-256.

## Messages

Every message is `{"type": ..., "payload": {"channel_id": ..., "body": {...}}}`.
Messages of the server also have `n` next to the body. It counts the messages to this
connection since it entered, from 1. After a gap a page connects again, and the
server closes a connection rather than skip a message. Byte strings are standard
base64. Fields without content are left out.

A page sends:

| Type | Body | Meaning |
|---|---|---|
| `voice_join` | in the payload: `media: 2`, `tab`, `group: {state, package}` | I come in. `state` (`run`, `number`, `proof`) is the one I hold, or null; the package is for the case that it is not the current one. `tab` names the page, the same after every reconnect (64 characters at most). Without `media: 2` and a `tab` there is no seat. `keep_media: true` says that the page still has the media connection it had before its WebSocket dropped, and would go on with it |
| `media_proof` | `state` | I now hold this state. Sent after every commit I followed. After my own only if I learn from `media_room` that it was taken, because the connection was gone meanwhile. A page may also ask to be let in then, and ours does |
| `media_offer` | `package` | Let me in; a new package each time. I do not hold the current state |
| `media_commit` | `base`, `next`, `commit`, `welcome`, `adds`, `removes`, `renews` | From the state `base` to the one with the proof `next`. Without a `base` it founds a group. One at a time: the next one waits for the answer. Without one for 10 seconds the page connects again |
| `media_propose` | `number`, `proposal` | Please renew my key in this state. Only the first one of a member in a state counts, also after it dropped, left or came in with another page: a commit on its way may use it, and whoever had a second one instead could not follow. So a page sends one and keeps its private key until the state ends. Counts for nothing within a minute of the last renewal |
| `media_complain` | `number` | I cannot follow the commit that led there. I drop that state for good and ask to be let in |
| `media_beat` | `heartbeat` | A signed sign of life |

The server sends:

| Type | Body | Meaning |
|---|---|---|
| `media_room` | `run`, `name`, `seats`, `number`, `lead` | Everything there is to know, after I came in. A seat has the fields of `media_seat`, and `proposal`: the one that counts in this state. Those of members who have left follow as `media_proposal`. A server that does not answer a join with it does not know this protocol, and the page leaves: after 15 seconds, and only if the server answered a ping that was sent after the join. Without such an answer the line may be dead, or the page was frozen and has not read it yet |
| `media_refused` | `next`, `reason`, `number`, `lead` | My commit that was to lead to `next` was not taken. Whatever changed meanwhile I was told before |
| `media_seat` | `user_id`, `status`, `guest`, `old_key`, `package`, `number`, `lead` | One seat is now `here`, `held` or `gone`. `guest` is true for one who came over a link. `old_key` is true when its member is not on the line and the group still has its key. This replaces all I knew about it, except the renewal its member proposed in this state: a commit on its way may use it, also when the member dropped or left. An honest server passes on one of each member in a state, and a page keeps the first. I am told about my own seat too |
| `media_lead` | `number`, `lead` | Only this changed |
| `media_commit` | `by`, `base`, `name`, `commit` or `welcome`, `adds`, `removes`, `renews`, `number`, `lead` | A commit was taken. Its sender gets neither `commit` nor `welcome`; who was let in gets the welcome; all others the commit. All proposals are settled. Its sender and everybody in `adds` wait no more: their packages are gone. They and everybody in `removes` have no old key any more |
| `media_proposal` | `user_id`, `number`, `proposal` | Somebody asks for the renewal of its key: at most one of each member in a state |
| `media_beat` | `user_id`, `heartbeat` | A sign of life, unchanged |
| `media_later` | `wait_ms` | Your package is not kept; ask again after this time. 0: nobody could let you in with it, send a new one. After a `voice_join` it comes just before `media_room` |

`number` and `lead` come together in every message that can change them, so a page
never acts on half of a change. `lead` is null while nobody leads.

`adds` names each member let in with the package used for it, `removes` who is
taken out, `renews` whose proposal is part of it. A member that is let in again
stands in both `adds` and `removes`. The server does not compare these names
with the content. The members do, and complain if they differ.

A tree holds no key twice, neither in a leaf nor in a node above. So a key belongs to
whoever showed it first, in a package, in a proposed renewal or in the group. The members
do not follow a commit that brings in the key of a package that waits, unless it lets that
member in: nobody could let it in any more. Whoever makes a commit uses neither a package
nor a renewal with a key that somebody else showed before. A page that comes back does not
know who of two in the room was first, and uses neither.

A package is good for one letting in, and so is its signature key: every new package has
a new one. A member does not follow a commit that lets in a signature key it has met,
and complains. Whoever makes a commit leaves such a package alone, as one that nobody
can use, also one that does not encode back to the very same bytes, one with a key that
not all browsers judge alike or can encrypt to (`usableKey.ts`), and one that takes more
than 640 bytes: the others would complain about the maker, at least some of them. The
members refuse every state with such a leaf. The old key of whoever sent such a package
is taken out all the same. A member that comes in where somebody was let in like that
stays, or one page could keep everybody else out: it starts the 80 seconds of rule 8 for
that leaf anew, as the server does, and none of the other limits.
Somebody who came in later cannot know that a key was used, and lets it in after 5
seconds. The others complain, and all have new keys less than half a second later. That
happens once for each such key and each newcomer.

One commit does all the work there is, as far as it fits: up to 20 packages, fewer when
the commit or the welcome would be too large. It takes up the first renewal each member
proposed, but none with a leaf the others would refuse. Whoever does not lead puts only
what is due into a commit. Nobody else's work waits because of what one member handed in.

A commit is refused as

| Reason | Because |
|---|---|
| `not_current` | it does not start from the current state, or its sender was away for too long and needs a new key |
| `not_lead` | somebody else leads, and nothing it does has waited 5 seconds, or 10 when its sender is a guest |
| `package_gone` | a package it used does not wait any more |
| `still_here` | it removes a member that holds the state, was let in or sent a heartbeat in the last 19.5 minutes, and has a key that came or was renewed in the last 42 minutes, also while only its seat is held. Who waits to be let in, or has no seat, can be removed |
| `nothing_to_do` | it does no work, and the sender's key was renewed less than a minute ago |
| `too_large` | see the limits |
| `malformed` | it contradicts itself, for example removes its own sender, names too many members or no `next` state |

A refused commit changes nothing for anybody. What made it wrong the page was told
before the refusal, so it looks again at what it knows. It never sends the same work
again unless something has changed: that would only be refused once more. Time passing
is such a change as well. After `not_lead` the same work may be right once it has
waited 5 seconds, and after `nothing_to_do` a minute after the last renewal, although
no message says so.
Our page tries the same again after 5 seconds. A member that its own clock wants out, while
the server calls it connected, it leaves alone for a minute after `still_here`, and does
the other work. It tries to take out one such member at a time, because the refusal does
not say whom it is about. `not_current`, although the commit started from the current
state, means that the page was away for too long: it asks to be let in.

A page without a state asks to be let in, unless it is waiting already: it waits as
long as its own seat has its package, and nothing else tells it that. If that is so
in `media_room`, or a `media_later` came before it, the server did not accept the state
the page came with, even if that is the current one, and the page gives it up. It goes
on sending in it as rule 8 says. A commit that lets it in, one of its own that is
taken, and a `media_seat` or `media_later` without it end the wait. Whoever a commit
takes out asks too, and does not complain about it.

`webrtc_kept`, with only a `channel_id`, answers `keep_media`: the media connection
goes on. If a `webrtc_offer` comes first, it is that of a new one, and the page lets go
of the old. What changed while the page could not be reached it is told again:
`screen_layers_wanted`, `screen_quality`, `cameras_capped`, and who has a screen or a
camera on. Whoever is not among those has neither. The server keeps one only for the page that has the other end, known by the
`tab` in its `voice_join`.

## Limits

| What | Limit |
|---|---|
| One message of a page | 128 KiB |
| Commit / welcome | 24 KiB / 64 KiB, before base64 |
| Members let in by one commit | 20 |
| Members removed and renewed by one commit | 150 together; the rest comes with the next one |
| Key package | 640 bytes; those of the pages have 479 at most. The server does not take one whose init, encryption or signature key is not in the usual form or is a point of small order, because browsers judge those differently |
| Proposal | 4 KiB |
| A member's leaf in the group | 640 bytes, also after a renewal, or the welcomes would grow too large. The pages see to that; theirs have 388 at most. The group itself has no extensions |
| Heartbeat | 256 bytes |
| Renewals of a member's key | one a minute |
| Members of a Talk | 150, then "Talk is full" |
| What a member sends for the group, except the `voice_join` | 30 messages and 1 MiB in a second, over all its connections. More closes the connection |
| What waits for a connection that does not read | 256 messages and 2 MiB. More closes the connection |
| A page pings every | 5 seconds; after 6 seconds without any message it counts as not there |

## Examples

`internal/ws/groupline/testdata` holds them as files. The Go tests write and check
them, and the web tests read them.

- `messages/`: every message once, from a `page-` or from the `server-`.
- `stories/`: what happens step by step, with the time, what a page did, and who
  was told what. A story has only the bodies.
- `names.json`: an epoch authenticator with its proof and name, and a package.
- `keys.json`: public keys, and whether a package may have them. The server
  (`usablekey.go`) and the web app (`usableKey.ts`) are held to the same answers.

The MLS parts are plain text there. In a package that text stands behind a header and
three made-up keys.

The rules in Go are in `internal/ws/groupline`, without sockets and with the time
passed in: rules 1 to 7, 11, and of rule 9 what the server takes. `internal/ws/grouproom`
holds the lock of each Talk and sends in order. `internal/ws` has the connections, the
seats and the budgets (rule 10). Rule 8 and the members' part of rule 9 are the web app's:
`web/src/lib/media/ownClock.ts` with the time passed in, and `sendPermit.ts` in the
frame worker. `groupLine.ts` there follows the server's messages, `groupWork.ts` says what
there is to do and whose turn it is, and `groupLead.ts` makes the commits. `lineCall.ts`
gives them the time and the socket's messages, and hands the keys to the frame worker.
