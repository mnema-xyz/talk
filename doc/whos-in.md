# "Who's in?"

A member asks whether others want to join something, for example "Among Us?" at
21:00, and says how many more people they need. Others answer *I'm in*. Once
there are enough, those who are in are told.

## What members see

- A button in the composer, or *Who's in?* in the "+" menu on a phone, in text
  channels and in the chat of a Talk. Not in conversations, forums or threads,
  and not for guests. `/whosin` does the same.
- The form asks for the plan, the time, how many more people are needed (3
  unless changed) and, if wanted, the Talk. *Like last time* asks the last
  question again; the device remembers it until the member signs out.
- A question sent with *Like last time* waits 5 seconds and can be undone.
- The question is a message with a card under it: who is in, how many are
  missing, and the buttons *I'm in*, *Not after all* and, for who asked, *Go
  ahead* and *Call it off*.
- When the round has enough people, those who are in and who asked get a push and
  a notice. 15 minutes before a planned start, those who said yes are reminded if
  there are enough; with too few, only who asked is told how many are missing.
  Those who said yes are told when it is called off; after the start, a round
  that already had enough ends without a word. Too few at the end: those who are
  in and who asked hear of it. Deleting the message calls the round off.

## Permissions

There is no new one. Asking needs what sending a message needs (*Send
messages*; slow mode, waiting times and automod apply). Answering needs *View
channels* and *Add reactions*; *Go ahead* needs both too. Calling off needs *View channels*,
also in a timeout.

## Limits

| | |
|---|---|
| Question | 300 characters |
| Start | now, or up to 7 days ahead; not later than the channel's auto-delete period |
| People needed | 1 to 50 besides who asks |
| Asking | 3 rounds in 10 minutes and 3 open rounds per member, 10 open rounds per channel |
| Answering | 30 changes a minute |

A start within 15 minutes counts as "now". A round asked for now, and a planned
one that had enough people, stays open until 2 hours after its start; a planned
one with too few closes at its start.

## Storage and data

A round is stored with its message. When the message is deleted, the round is
removed 7 days after it ended. Erasing an account removes its rounds and
answers. The data export lists the rounds a member asked or said yes to
(`rounds.json`).

Bots find the round in the `round` field of a message
([gateway events](gateway-events.md#message_create-and-message_update)); they
cannot ask or answer.
