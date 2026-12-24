# Long call

One Talk of eight members (six Chromium, two Firefox) over half an hour on a throwaway build machine, against the released image
started with this repository's `docker-compose.yml` behind an HTTPS proxy. Every member is a browser of its own in a network of
its own (`net.sh`), so one line can be cut or limited to the relay without touching the others.

- `runs.json`: which calls the workflow runs side by side, `calm` first and the others only when it was whole. `released` is the image named in
  the workflow, `next` is built from this very commit, so the changes to be tried are merged into this branch; `plan.ts`: who does what and when.
- `page.ts`, `member.ts`: twice a second every page notes the sound that was really played per speaker (energy, not packets) and
  a small copy of every picture it shows.
- `judge.ts`: who should have heard and seen whom, every gap with what happened around it, memory, processor, error lines.
  It works on the readings alone: `node e2e/long-call/judge.ts <readings>`.
- The plan `calm` comes first: nobody touches anything for ten minutes. If that call is not whole, no other number counts. Its last
  minute mutes one member and cuts one line, to prove that the readings show a silence.
