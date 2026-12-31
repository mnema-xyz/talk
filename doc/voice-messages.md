# Voice messages

A member records a short message, listens to it and sends it. Everybody who can
see the message can play it. With an optional program beside the server
([below](#text-under-a-voice-message)), a reader can also ask for its text.

**Not tried on real phones, nor in the Mac app.** Recording on an iPhone or iPad
needs iOS 18.4 or newer; playing needs iOS 17 or newer.

## What members see

- While nothing is typed or attached, a microphone stands in the place of the
  send button, in channels, threads, conversations and the chat of a Talk. It
  takes *Send messages* and *Attach files* and a browser that can record Opus in
  WebM. There is no permission of its own.
- A tap starts and a tap stops; holding the button works too. What was recorded
  can be listened to and deleted before it is sent. Nothing leaves the device
  before *Send*.
- One recording runs at a time. In a Talk the member is asked to leave it
  first. A recording ends and is kept when nobody can see it run any more: the
  page is hidden, or a dialog, the channel list, the member list or a thread
  opens over it. One that is not sent stays with its channel until the page is
  reloaded or the member signs out.
- The player has a position bar and speeds. Guests of a
  [guest link](guests.md) hear voice messages in their place; they cannot record.
- A push for a voice message without text says "Voice message".
- Bots receive the attachment with `is_voice`
  ([gateway events](gateway-events.md#message_create-and-message_update)) and can
  download it like any attachment.

## Limits

| | |
|---|---|
| Length | 5 minutes (the recorder stops at 4:59.5, earlier when the file would grow too large) |
| Size | 4 MB, or the member's own upload limit when that is lower |
| Per member | the same upload rate, daily quota and media limits as for any file, plus slow mode and automod |
| Format | the browser sends Opus in WebM; the server writes it anew as MP4 and stores only that |

A forum channel takes a voice message only as a reply in a post, not as a new
post.

## Storage

A voice message is stored like a file and is **not end-to-end encrypted**: the
operator of the server could listen to it. What is said in a Talk is encrypted in
the browser, so an honest server cannot hear it.

It is an attachment like any other: it lies in the object storage,
counts against the quota, is removed with its message, by auto-delete or by
`MEDIA_RETENTION_DAYS`, and is part of its author's data export. Five minutes of
speech are about 1.3 MB.

## Text under a voice message

Only on a server whose operator has set up the transcriber. A member who can see
a voice message presses *Show text*; the first one to ask queues the job, and
the text then shows for everybody who asks. It is one line of plain text, marked
as written by a program, and it may be wrong. Automod is asked as well: where it
would refuse the same words typed, there is no text. Only the author of the
voice message can remove its text, for everyone and for good. Guests and bots
get no text. A member can wait for two texts at a time, the whole community for
20.

Without the transcriber nothing else changes: voice messages are recorded and
played as above, and the menu of a voice message says that this community has no
text for them.

### Setting up the transcriber

It is a second container. It has no route to the internet, a read-only disk and
a memory limit of its own, and the app alone talks to it.

**No image is published.** It is built from the repository, so the server needs a
checkout of the release it runs (the build downloads the speech model, about
670 MB, and checks every file against a fixed sum).

1. In the checkout, keep `docker-compose.transcribe.yml` next to
   `docker-compose.yml`.
2. Add to `.env`:

   ```sh
   COMPOSE_FILE=docker-compose.yml:docker-compose.transcribe.yml
   COMPOSE_PROFILES=transcribe            # several: autoupdate,transcribe
   TRANSCRIBE_TOKEN=<output of: openssl rand -hex 32>
   ```

3. `docker compose build transcriber`, then `docker compose up -d`. The app
   restarts once, because it joins the new network.

**After an update of the server, build it again**: check out the new release,
then `docker compose build transcriber && docker compose up -d`. `docker compose
pull` skips this container. If you set `TRANSCRIBE_IMAGE` to an image in a
registry of your own, pull that one by hand.

`GET /api/health` lists `messages.voice_text` while the app has both the address
and the token. `TRANSCRIBE_URL` is set by the compose file.

What it needs:

| | |
|---|---|
| Memory | 2 GB while a text is made (the model used up to 1.7 GB in our test), about 20 MB otherwise. A host with 2 GB in all cannot run it |
| Disk | about 750 MB for the image |
| Processor | two threads at most, behind calls and chat. In our test on an Apple M5 about 15 to 30 seconds of processor time per minute of speech. Not measured on x86 or a NAS, so expect other numbers there |
| Languages | 25 European languages. **No Turkish and no Arabic** |

Texts are made one after the other, so a long queue takes a while. While the
program cannot be reached, a job waits for up to an hour and is then dropped;
the reader can ask again.

The speech model is Parakeet TDT 0.6B v3 by NVIDIA (CC BY 4.0); what else the
image contains is listed in
[deploy/transcriber/NOTICE](../deploy/transcriber/NOTICE).
