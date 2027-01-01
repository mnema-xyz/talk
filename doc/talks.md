# Talks: lobbies, temporary Talks and invitations

A **Talk** is a voice room. Since 1.2 members can open Talks of their own
without the *Manage channels* permission. This page describes the three
parts: Create-a-Talk lobbies, starting a Talk from a direct message, and the
access presets in the Talk settings. The server advertises the whole feature as
`talks.lobby` in the `features` list of `GET /api/health`; a web app hides the
new interface when the name is missing.

## Create-a-Talk lobbies

A member with *Manage channels* marks a permanent Talk as a **lobby** (Talk
settings, or `is_lobby` in `PATCH /api/admin/channels/{id}`). Nobody ever sits
in a lobby. When a member joins it:

1. The server checks that the member may view and join the lobby, like for any
   Talk, and that they have opened fewer than 5 Talks in the last 10 minutes and
   that the lobby has fewer than 50 temporary Talks open.
2. It creates a **temporary Talk** in the lobby's category, named after the
   lobby: "<lobby name> 1", "<lobby name> 2", ... (the lowest number no
   temporary Talk of that category uses under that name; a very long lobby name
   is cut so the name stays within the channel name limit). Renaming the lobby
   leaves open Talks as they are; new ones use the new name,
   with the lobby's member limit and a copy of its permission overwrites. Who
   may see and join the temporary Talk is exactly who may see and join the lobby.
   It sorts directly behind the lobby and moves no permanent channel.
3. It sends `talk_moved` (`{from_channel_id, channel_id}`) to the connection that
   joined. The client then joins the new Talk with its ordinary `voice_join`,
   so media setup and the SFU are the same as for every Talk. The member is never
   listed in the lobby.

If the lobby opened no Talk, the member gets `voice_kicked` with the reason
`talk_rate_limited` or `talk_unavailable`.

Changing a lobby's permission overwrites copies them again, in the same transaction, to every temporary Talk that is open from it, and the usual permission sweep disconnects members who lost *View channels* or *Connect*. A temporary Talk's permissions always and only mirror its lobby: `PUT /api/admin/channels/{id}/overwrites` on a temporary Talk answers 409 ("Temporary Talks follow their lobby's permissions"), for everyone. A leader can only rename the Talk and set its limit.

Temporary Talks are not part of the saved layout: a layout change ignores them
(`PUT /api/admin/layout`), and they are marked with `is_temp` in the channel
list, next to the lobby's `is_lobby`.

### Leader

The member who opened a temporary Talk is its **leader** (`leader_id` in the
channel list). The leader can rename the Talk and set or clear its member limit
(`PATCH /api/talks/{id}`) without *Manage channels*, for that Talk only. When the
leader leaves, the member who has been in the Talk longest becomes the leader.
Every change is broadcast as `talk_leader` (`{channel_id, leader_id}`; `leader_id`
is null when nobody is left). The leader is shown with a small green mark in the
Talk's member list.

### Removal

An empty temporary Talk is removed 30 seconds after its last member left (the hub
already keeps a member whose connection dropped for 30 seconds, so a reload does
not lose the Talk), or 30 seconds after it was opened when nobody entered it. The
removal is recorded in the audit log as `channel.delete` by `system`, with the
details `temporary: true` and the reason. After a restart the server removes all
temporary Talks, because nobody is in a Talk then.

## Joining, and coming back after a reload

The server keeps the place of a page that reloads for 30 seconds, so a join waits for the browser only a few of them. A
microphone the browser has not handed over after 5 seconds (its question is still open, the device hangs, the model of
the noise filter is still loading) does not hold the member back: they are in the Talk and hear the others, a notice says
that the microphone is awaited, and it goes onto the running call as soon as it is there.

In WebKit (Safari, every browser on iOS, the desktop app on a Mac) a page that comes back into its Talk leaves the
microphone alone until 1.5 seconds after the page before it in this tab went away (`HANDOVER_MS` in
`web/src/talk/composables/webrtc/micHandover.ts`). In automated tests, which use the test microphone built into WebKit, a
microphone opened sooner was sometimes silent for as long as it stayed open, although the old page stops its tracks as it
leaves; opened after that time it never was. Why is not fully known, nor whether a real microphone does the same. Only
the microphone waits: the member is in the Talk at once, and who mutes themselves
meanwhile is muted when it comes. Nothing is said about this short wait. The moment comes from the note described below,
so a page that is loaded again while it still waits counts from there, and other browsers and first joins never wait.

A tab comes back into a Talk by itself only if this very tab was in it, went away less than 30 seconds ago (a reload, or
a closed tab that is opened again) and is still signed in as the same member. It comes back as it was: who was muted is
muted, who was deafened is deafened, both before the page asks for the microphone, and with push to talk the microphone
is closed until the key is held. Any other tab of the browser, a
duplicated one too, only shows who is in the Talk and [asks before it takes the call over](#taking-a-call-over-from-another-device).
The page leaves the note for this in the tab's `sessionStorage` at the moment it goes away, so a tab or browser that
crashed, a browser that keeps no session storage and a desktop app that was quit do not come back by themselves: the
member joins again, and for up to 30 seconds is asked whether to take over the seat that is still held.

Whoever closes the tab of the call and goes on in another tab of the browser keeps the call there: the closed tab, opened
again, neither takes it back by itself nor brings its old microphone setting with it, and asks like any other tab. It
knows from an id that every join leaves in `localStorage`; a browser that cannot store it does not come back by itself.
A call that went on on another device is not known to the tab: opened again within the 30 seconds, it takes the call back.

A call that comes back by itself is decided by how long the server was gone, as far as the page can tell (`AS_IT_WAS_MS` is two minutes and `TAKE_UP_MS` is ten, in `web/src/talk/composables/webrtc/returnCall.ts`). Up to two minutes it comes back as it was, camera and screen share included. After two minutes, and until ten, the microphone is muted and the camera and the screen share end, and the member is told; someone already muted stays muted, and push to talk stays push to talk. After ten minutes, or when the clock was set back, the call ends and a notice stays up, with Join. Two gaps with no answer from the server between them add up; an answer between them starts the count again. A join that waited because the socket was down, a lobby included, counts from the moment it began to wait. Joining again never starts the camera or a screen share.

## Start a Talk from a direct message

A conversation has no call of its own. In the header of a direct message
the call button ("Call (starts a Talk)", `POST /api/dms/{id}/talk`) opens a temporary Talk **that belongs
to the conversation** and posts an **invitation card** into it. No lobby and no
admin setup are needed, so it works on a fresh community. The Talk is a temporary
Talk without a lobby (`is_temp`, `lobby_id` NULL) with `channels.dm_id` pointing
at the conversation (migration 0079): the permission snapshot lets only the
conversation's members see and join it, the Owner and Administrators included
(like the conversation itself). Membership is what lets a member see it, not
*View channels*: no role and no category or channel overwrite of the community
grants or takes anything there, so a community that hides its channels from
@everyone does not lock its members out of their calls; what they may do there
(*Connect*, *Speak*, *Video*, *Send messages*, *Attach files*, *Add
reactions*, *Disconnect members*) is what they hold server-wide, a timeout and
the new-member speak wait included. A member added to a group gets it too, a member
who leaves a group loses it at once (a seat in it ends as for any lost Talk
right, and the others see them leave the call), it shows
in the sidebar of its members only, and it is deleted when it is empty (like any
temporary Talk) or when the conversation is. Its chat follows the conversation's
writing rule: after a block in a conversation of two nobody writes there any
more, while the Talk and its seats stay as they are ([blocking](moderation.md#blocking-a-member)). Nothing about it reaches the audit log (who joined it, renamed it, was removed from it or when it went), because that would tell the Owner who called whom; for the same reason it is no community channel that an event's location or an automod rule's exemption can name, and the administrative channel routes (rename, delete, duplicate, auto-delete, overwrites, layout) answer for it exactly what they answer for a channel that does not exist; its leader renames it with `PATCH /api/talks/{id}`. The admin-wide kick (`POST /api/admin/users/{id}/kick`) is still recorded as `user.talk_kick`, which names the member but no Talk, also when it ends a call; removals written by older versions as `user.talk_kick` stay in the log, readable by the Owner and Administrators. It is led by whoever started it and
counts against the 5 new Talks per 10 minutes. While in a Talk, "Invite to my
Talk" (`POST /api/talks/{id}/invites` with the conversation) posts the same card.

The card is an ordinary message whose embed carries `talk_id`. Only the server
sets it (webhook payloads cannot). Its **Join** button runs the normal join, so an
invitation never lets anyone into a Talk they could not join: a member who cannot
see the Talk sees it as unavailable.

### Ringing

Starting a Talk from a conversation, or sharing a Talk into one ("Invite to my
Talk"), also *rings* the conversation (`internal/chat/dm/dm_calls.go`). Nothing
about the room changes: it is still a Talk, and the card in the conversation
still works. The ring is what makes the invitation visible where the member is:

- **Events.** `dm_call_ring` goes to the conversation's members' sessions that
  asked for conversations (`?dm=1`), the caller's own included. It carries the
  Talk, the invitation message, the caller and how long it rings
  (`ring_seconds`, 45 by default). `dm_call_end` says it stopped ringing:
  `answered` (another member entered the Talk; `user_id` says who, so their
  other devices and the other members drop the card), `cancelled` (the caller
  left before anybody joined, or started another Talk in the conversation),
  `timeout` (nobody joined in time) or `ended` (the last member left). `active`
  is true while somebody is still in the Talk. Both are additive: a client that
  ignores them still gets the card as an ordinary message.
- **Missed call.** After `cancelled` and `timeout` the server writes a "missed
  call" message in the conversation (an embed with `call: "missed"`, written by
  the caller, set by the server only) and announces it with `message_create`
  before `dm_call_end` (`message_id`). It is an ordinary unread message, so the
  conversation gets its badge and the preview reads "Missed call". It does not
  count towards the cap on a starter's unanswered messages. A call that rang out
  while the caller waits in the Talk leaves one record, and a member who joins
  later writes nothing more.
- **After a reload.** `GET /api/dms` and `GET /api/dms/{id}` carry `call` (the
  Talk, the caller, `ringing` and the seconds it still rings) for a conversation
  with a call going on, and `last_message.call` names the card and the record
  of a call, so a window that opens during a call shows it. The calls are kept in
  memory: a restart ends them, together with their Talks. A page that was in one is told `voice_kicked` with
  `talk_unavailable` when it comes back, leaves the call and says that the Talk has ended.
- **The web app** shows an incoming call card (caller, "is calling you", Join,
  the conversation and Dismiss) over whatever is open, a phone on the
  conversation in the sidebar while a call rings or goes on, and to the caller
  "Calling …" with Cancel, then "… hasn't joined". Joining on one device ends the
  ring on the member's others. A muted conversation, a blocked caller and
  do not disturb show no card or sound (do not disturb still shows the card
  quietly), and the ringtone is the sound effect "Incoming call ringtone" in the
  audio settings (volume, output device and the switch for it apply). A
  notification of the operating system says "{name} is calling you" with
  "Direct message · Click to join", and Web Push says the same; using either
  opens the conversation at the card.

## Access presets

The Talk settings (Talk context menu, or the settings button in the Talk header)
offer three presets, all plain writes of the per-channel permission overwrites and
the member limit, no new permission model:

- **Everyone** clears the denial of *View channels* and *Connect* for @everyone.
- **Only these roles** denies both to @everyone and allows them for the chosen roles.
- **Limit** sets the member limit.

On a lobby they decide who may open Talks (its temporary Talks follow it); a temporary Talk itself offers only the limit. They need *Manage channels* (and the rank and permissions that editing overwrites
needs anyway); a Talk leader can use the limit.

### Member limit

A Talk with a limit (1-999; 0 is unlimited) shows `N/limit` in the sidebar, live from the voice state events, in a warm colour once it is full. A join that would exceed the limit is refused with `voice_kicked` and `reason: "room_full"`, and the sidebar says so before trying. The check and the seat are taken under one lock, so two joins for the last seat cannot both get in. A member who is already in the Talk (a second tab or device) is never refused, by the server or by the sidebar. Members with *Disconnect members* in that Talk (Administrators and the Owner hold every permission) may exceed the limit, so `3/2` is possible: the permission to remove people from a Talk already marks its moderators, and *Manage channels* is not needed because its holders could raise the limit anyway. A lobby holds nobody and shows no counter.

## Stages

A Talk can be a **Stage**: a room with a speakers' row and an audience. Without
*talk power* nobody sends audio, camera or screen there. A member with
*Manage channels* turns a permanent Talk into a Stage (and back) with "Make Stage" /
"Make normal Talk" in the Talk's context menu, or creates a Talk as Stage
(`is_stage` in `PATCH /api/admin/channels/{id}` and `POST /api/admin/channels`).
Lobbies and temporary Talks cannot be Stages. Making a Talk a Stage silences its
audience at once; making it a normal Talk again lifts every limit and forgets all
talk power and hands. The advertised feature name is `talks.stage`.

**Talk power** belongs to one stay in the Stage. Holders of the permission
*Manage stage* (bit `1 << 24`, off for @everyone, always held by the Owner and
Administrators, allowed per Stage through a channel overwrite) have it
implicitly and can give it to and take it from any member in the Stage. It is
cleared when the member leaves, and the member still needs *Speak* (and *Video*
for camera and screen), as in any Talk.

The server decides, not the interface: the media peer of a member without talk
power is told which sources it may not publish (audio, the sound of a screen
share, camera, screen), the same mechanism *Speak* and *Video* use, and anything
already published is unpublished. A client that ignores the interface sends
nothing anybody hears.

**Raising a hand.** A member without talk power who may speak raises their hand
(`stage_hand` with `raised: true`). Holders of *Manage stage* see the queue,
oldest first, and accept with one click (that gives talk power and lowers the
hand) or dismiss. Everybody in the Talk receives the events and `talk_power` /
`hand_raised_at` on the members of `voice_snapshot` and `voice_state_update`.
The hand goes down by itself when talk power is given, and when the member leaves.

| Client event | Payload | Needs |
|---|---|---|
| `stage_hand` | `{raised}` for the member's own hand; `{user_id, raised: false}` dismisses another's | being in the Stage and *Speak*; *Manage stage* to dismiss |
| `stage_talk_power` | `{user_id, granted}` | *Manage stage*; the target is in the Stage |

| Server event | Payload |
|---|---|
| `stage_hand` | `{channel_id, user_id, raised, at?}` |
| `stage_talk_power` | `{channel_id, user_id, granted}`; `granted` is the effective state, so a manager shows as a speaker |

Both go to the members of the Talk only. Commands are limited to 30 per 10 seconds
per member. Anything the server refuses (a stranger, a missing permission, a normal
Talk) is dropped without an answer.

## Live reactions

Any member in a Talk, Stage or not, can send a short-lived reaction: an emoji,
including a custom emoji of the community, which floats briefly over their tile
(`talk_reaction` with `{emoji}`; the feature name is `talks.reactions`). The server
sends `{channel_id, user_id, emoji}` to the members of that Talk and stores
nothing: a reaction is in no history and no export, no webhook or bot sees it. A
reaction needs *Add reactions* in the Talk (a timeout takes it), at most 5 per 10
seconds per member are relayed over all their connections, and an invalid or
unknown emoji (a custom emoji that does not exist) is dropped. With reduced motion
the web app shows a still badge instead of a floating emoji.

## A member whose sound does not arrive

Media is encrypted in the browser with keys the members of the Talk share ([the media group of a Talk](talk-lead.md)). Everybody follows the same order of keys, which the server gives. When a member's frames reach another member but cannot be opened, for example because one of the two has lost the keys, the Talk says so instead of showing a healthy call:

- After 3 seconds the member's tile shows "Rebuilding the connection" and no speaking ring; after 30 seconds it shows "Sound is not arriving" instead, because nothing promises a repair. An ordinary change of the keys is over within about a second (measured: no gap above 0.8 s in the decoded audio over repeated key changes, joins and leaves), so it never shows this.
- After 15 seconds a notice under the Talk's header offers to join again, but only to a member who cannot hear more than half of the others who send sound: joining again gives that member new keys. If only a minority is silent, the fault is most likely theirs: no notice, only their tile. One or two hostile members of five therefore change nothing but their own tiles.
- The notice can be closed and then stays quiet for those members until they were heard again. If it says a camera or screen share is on, it adds that they have to be started again after joining. After one rejoin that did not help it does not come back with the button; it only says that the sound of the members does not arrive and that they should join again. If joining again does not happen (a declined question, a refusal), a notice says so and offers to join.
- A screen reader hears one combined sentence for all tiles, and a member changes it at most once in 30 seconds.

The call reports the members as a map of user id to the time (`clock.now()` of `web/src/lib/media/clock.ts`) since when their frames arrive but do not open; the web app copies it every second into `voice.unreadableSince` (`talk/composables/webrtc/unreadablePoll.ts`).

### When the others do not hear you

A page sends only as long as it can be sure who could listen. When it cannot, it stops, and a notice says so and why. The notice stays until the page sends again:

| The notice says | When |
|---|---|
| The others cannot hear or see you right now, and you may not hear them either | the page has had no keys for 10 seconds, for example because its connection is gone |
| ... someone who is no longer in this Talk could still listen | somebody who left still has the keys after 80 seconds |
| ... someone in this Talk has given no sign of life for a long time | nothing has shown for 45 minutes that a member is still there |
| ... the keys that protect this Talk have not been renewed for too long | the page's own keys are older than 40 minutes, or somebody else's older than 75 |

Nearly always this ends by itself, and in an ordinary call none of them shows. If it does not, leave the Talk and join again; the notice says when all have to do that. A short drop of the connection (up to about 20 seconds) is not heard at all: sound and pictures have a connection of their own.

### Who can take part

A page and its server have to speak the same protocol for the keys. A page that was open while the server was updated to 3.4 or back is turned away when it joins a Talk, and says that it has to be loaded again (the desktop app: started again). Chat goes on meanwhile. A Talk holds up to 150 members; then it is full, whatever limit it has.

## Taking a call over from another device

The browser and the desktop client are both sessions of the same web app, and one account may be signed in on several at once. Joining a Talk while the account is already in a Talk on another session (the same Talk or a different one) asks first: "You are in <Talk> in another window or on another device. Take over here?" Confirming moves the call; cancelling changes nothing.

- The confirmed join is sent with `takeover: true`. The server seats the new session first; only when its media connection is up does it end the voice of the account's other sessions, each told `voice_kicked` with `reason: "voice_taken_over"`. If the new join fails, the old call carries on.
- Only the voice ends. The old session stays connected and keeps its text and chat. It shows "Your call moved to another window or device" with a "Back here" button, which takes the call back without asking again.
- Of two takeovers at the same moment the later seat wins; exactly one session keeps the call.
- Mute and deafen are not carried over: the new session starts from its own saved settings, and device choices stay per device.
- Without `takeover` nothing changes: a second session joining the same Talk replaces the first (`voice_kicked` with `joined_elsewhere`), and one joining a different Talk is seated there as well. Rejoins nobody asked for (after a reload) never ask. A session that reconnects its WebSocket resumes its call with `resume: true`; if another device took the call over meanwhile, the server refuses with `voice_taken_over` instead of taking it back. Only the page whose call was taken over is refused (pages send a `tab` id for this); a resume that only replaces the account's own stale socket, including the taker's own reconnect, always succeeds.
- A device that vanished without leaving (closed lid, lost network) stays listed for the 30 s voice grace period, so a join in that time still asks once (also from the same device, for example after the only window was closed hard, where the prompt's "another window" is the one just closed); confirming simply ends the leftover.

## Waiting notices

A member can turn on the bell of a permanent Talk (or a lobby, which covers the temporary Talks opened from it) to receive a Web Push notification when somebody waits there. The feature is advertised as `talks.notice` in the `features` list of `GET /api/health`; while it is absent, the routes answer `404` and the web app hides the bell, the offer after leaving alone, the first-join notice and the settings section.

- **When a notice fires.** A countable member joins a Talk that has been empty for 10 minutes (tracked per Talk in `talk_occupied`, without names, refreshed once a minute while occupied so a restart does not treat a busy Talk as empty) and at least one countable member is still there 60 seconds later. A resumed connection (`resume: true`) never starts a notice.
- **Who is named and who is told.** Guests and bots are excluded before any other rule: they are never named, never counted, never mark a Talk occupied and never receive notices. Members can switch off "Others may be told when I am waiting in a Talk" (`PUT /api/me/talk-notices`); while off, they are neither named nor counted and start no notice. A recipient must hold *View channels* and *Connect* on the Talk, have room to join (or *Disconnect members* when full), not be in any Talk, not be on Do Not Disturb / focus or have muted the Talk, not be inside their quiet hours (23:00–09:00 by default in their saved IANA time zone), and not be signed out. Blocks in either direction omit that name; if no name remains, no notice is sent. Every quotation mark is stripped from a display name before the locale's quotation marks are placed around it.
- **Caps and privacy.** At most 1 notice per member and Talk in 16 hours, at most 4 per member across all Talks in 16 hours, and at most 1 notice started per member in 12 hours — all measured by the database clock, unaffected by restarts, time-zone changes or toggling a bell off and on. Nothing records who was announced to whom; `talk_notices` and `talk_notice_prefs` are included in the member's data export and deleted on account erasure.
- **In the web app.** The bell is in the Talk's header; with it on, a line shows the quiet hours. *Settings > Talk notices* lists the Talks, the quiet hours and the switch about being named. A member who leaves a Talk in which nobody else was, and has no bell there, is shown the empty Talk again with an offer to turn it on. An offer nobody answers comes at most once a day per Talk; after “Not now” it stays away for 30 days. Both are remembered on that device only and forgotten at sign-out. The first time a member joins a Talk, one notice says that others can be told, with the switch beside it; that it was read is remembered in the browser only. With the bell shown, a phone-sized Talk header leaves joining to the button in the stage.
- **Delivery and click.** Notices are sent as type `message` pushes with `channel_id`, optional `channel_slug` and no `message_id` (10-minute TTL), queued only when the push send queue has room (`addIfRoom`) so they never evict ordinary message pushes. Clicking the notification opens `/v/<slug>` (or `/v/<id>`).
- **What was not tested on real devices.** Automated tests cover the server rules, push encryption and queue limits, service-worker click routing, and the web interface in headless browsers; delivery to a closed app on a physical Android phone or iPhone via vendor push relays was not exercised in this suite.

## Limits

| What | Limit |
|---|---|
| Temporary Talks one member opens | 5 per 10 minutes |
| Temporary Talks per lobby | 50 |
| Edits and invitations per member | 30 per minute |
| Empty temporary Talk | removed after 30 seconds |
| Stage commands (hand, talk power) per member | 30 per 10 seconds |
| Live reactions per member | 5 per 10 seconds |
| Talk notice bells per member | 20 |
| Talk notice changes per member | 30 per minute |
| Waiting notices per member | 1 per Talk / 4 overall per 16 hours; 1 started per 12 hours |
