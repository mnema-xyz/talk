# Phone browsers

A small page that reports what it can find out about the window it sits in and what happens to its sound, opened in each kind of
window a phone has: the browser, the browser window of the system inside an app, and an app's own web view.

- `page.html`, `page.js`, `server.mjs`: the page and what it reports (`pages.jsonl`).
- `ios/`: an app that shows the page, and the tests that press the buttons and answer the questions (`fingers.txt`), in a simulator.
- `android/`: the same in an emulator whose microphone hears a 1000 Hz tone; `ear.raw` is what its loudspeaker played.

A simulator is no phone: calls, headsets, the silent switch and the makers' own changes are not in it.
`.github/workflows/phone-browsers.yml` runs it, only on its own branch.
