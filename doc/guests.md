# Guests and guest links

A guest link brings somebody without an account into **one** place of the
community, for a short time. The person opens the link, reads the rules, types a
name and is in. A name that reads as `@everyone` or `@here` is refused.

A reload goes on with the visit. A new tab in a browser that still has one asks
first: *Continue as …* or *Start new*, which ends the old visit. On a shared
computer the next person need not be the same one. A closed tab that the browser
brings back counts as the old tab.

Guest links are on. The administrators can switch them off for the community.
Links into channels that not every member sees are not released yet.

## What a link opens

| Link to | The guest sees | The guest may |
|---|---|---|
| a Talk | who is in it, and its chat from the moment they came in | listen, speak, write, react |
| a text channel | what is written from the moment they came in | write, react |
| one forum post | the whole post with all its answers | write, react (not if it is locked) |

Nothing else: no member list, no other channel, no threads, no direct messages,
no search. A guest cannot send files, share a camera or a screen, start polls or
use commands, and their messages notify nobody by name. Members see a small icon
beside a guest's name everywhere, and "(guest)" in notifications.

A guest never stays alone in a Talk: two minutes after the last member left they
are out.

## Who may make a link

Members who may invite in that channel (*Create invites*, or *Manage invites*)
and see it themselves; for a Talk they also need *Connect*. Sharing a channel
that @everyone does not see also needs *Manage channels*, and such a link always
asks. The right is looked up again every time somebody comes in and all the time
somebody is inside: **when its maker loses the right, the link and its guests are
over.** The same holds while the maker is in a timeout, disabled or banned.

*Ask me*: the link does not let anybody in by itself. A question goes to the
members who could make the link themselves; for a Talk, to those who are in it.
The first answer counts. Whoever is refused is told the same as somebody nobody
answered.

## What an owner can switch off

| What | Where | Effect |
|---|---|---|
| Guest links as a whole | `PUT /api/admin/guests/settings` `enabled: false` | no link works, guests who are inside are out |
| Links by everybody who may invite | the same, `who: "manage_invites"` | only holders of *Manage invites* make links; links and guests of others are over |
| Pause, 1 to 24 hours | `PUT /api/admin/raid/guests` | nobody comes in, no link is made, no guest becomes a member; who is inside stays |
| All guests out | the same, `remove_guests: true` | also closes every link for good and sends everybody away |
| [Lockdown](moderation.md#raid-protection) | *Raid protection* | shuts this door as well |

The first two are for the Owner and Administrators, and so are the others. A
single guest is sent away by the maker of the link, by holders of *Kick members*
and, in a Talk, of *Disconnect members*; from then on their link asks about
everybody.

**A removed or banned person is not recognised in a private window** or in
another browser: they come as somebody new. That is why the link asks after a
removal. To keep somebody out for certain, close the link or pause guests.

## Limits

| What | Limit |
|---|---|
| Life of a link | 1, 4 (default) or 24 hours |
| Guests at once | 1 to 10 per link (default 10), 10 per place over all links |
| New guests | 20 in 10 minutes per link, 30 per place; from one address 10 an hour and 3 at once per link |
| Links | 3 open per member and 10 new an hour; 20 open for holders of *Manage invites* |
| A visit | 12 hours at most; over after 30 minutes without a connection |
| Codes | 10 wrong ones an hour per address, 20 questions in 10 minutes |
| *Ask me* | 3 people waiting per link, 2 per address; a question lives 2 minutes; after a no 10 minutes until the next from there |
| Messages | 20 a minute per guest, 60 a minute for all guests of a link |
| Files loaded | about 1 GB at once per link, and again within each hour |

The waiting times of new members ([raid protection](moderation.md#raid-protection))
hold for guests as well, counted from the moment they came in.

## Becoming a member

A guest can ask once per visit. That gives nothing. A member who sees the place
and may invite to the whole server can allow it; it stands in the audit log with
their name, counts like one of their invites and can be taken back until it is
used. The guest then chooses a username and a password. The name, and what they
wrote, stay. The profile says who took them in, until that member's account is
deleted.

## Operating

**Relay.** Guests get only the relay
[built into the server](operations.md#built-in-turn-relay). Credentials for an
external one could not be taken back when a visit ends. So **with only an external
relay (`WEBRTC_TURN_URLS`, and the built-in one off or on `auto`) a guest behind a
strict network gets no sound.** Set `WEBRTC_BUILTIN_TURN=on` to run both.

**Behind a proxy** the limits per address need the real address
([`TRUSTED_PROXY_CIDRS`](operations.md#reverse-proxy-and-trusted_proxy_cidrs));
without it all guests share one.

**Metrics.** `mnema_guest_codes_total{result}` counts the codes tried at the door:
`right`, `wrong`, and `limited` for those refused because of too many wrong ones.
Many `wrong` or `limited` ones mean that somebody is trying codes; pause guests
if it worries you. The codes themselves stand in no log and in no metric.

## What is kept, and for how long

| Data | How long |
|---|---|
| Name, link and times of a visit | until somebody deletes them, or `GUEST_RETENTION_DAYS` after the visit (default `0`: kept) |
| The text of their messages | like a member's: the channel's auto-delete (off by default), and with the visit when it is erased |
| The address of the guest, shown only to the Owner | `GUEST_ADDRESS_DAYS` after the visit (default 7, `0`: never stored, at most 30) |
| The visit or the address, while a report about the guest is open | until the report is closed, at most 30 days after the visit |
| A keyed hash of the address, for the limits | 24 hours after the link ended |
| Closed and expired links | 30 days, and as long as a visit through them |
| The line "came as a guest" in a chat | shown for 7 days after the visit, 200 at most |

The name and the messages of a guest say who invited them and when, also long
after the visit: "Guest, invited by Anna". Once Anna's account is deleted it says
"a deleted member".

A job does the deleting, once a minute and a few at a time (`guest_clean_up` in
the job metrics). With a retention, a guest who left nothing behind is deleted
completely; of the others an empty account "Deleted member" stays, like after the
[deletion of an account](operations.md#account-deletion-and-data-exports), and
entries about them in the audit log lose names and details. The empty messages
stay where they were, so the answers of members stay readable. The job keeps its
state only in the database, so a restart goes on where it was. Notes of the
moderators stay, as for members.

Who became a member is a member: the job never touches them.

**Sooner, on request.** An administrator can delete one guest at once with
`DELETE /api/admin/guests/{userID}`: the same as the retention does. A guest who
is still inside is sent away first, and their link asks about everybody from then
on. `GET /api/admin/guests` lists the newest 1000 visits with name and times, so
a request that names both can be matched; make sure that it is the right one of
two guests with the same name. While a report about the guest is open the
deletion is refused (409) and nothing changes: close the report first. Somebody
who became a member deletes their own account. The audit log keeps that somebody
was deleted and by whom (`guest.erase`), without the name.

What the server cannot delete: copies that bots and webhooks have taken, and
backups. Delete the guest again after restoring an older backup.

## API

Members and administrators use the routes with the tag *Guests* in
[`api/openapi.json`](../api/openapi.json); the routes under `/api/guest/` are for the
guests' own page, with a cookie of its own that no other route takes. Bots and
webhooks get `is_guest` with the author of a message and are not told that a
guest came. 
