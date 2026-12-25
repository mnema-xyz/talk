# Real Safari in a Talk

A Talk of three, with the Safari that is installed on a macOS build machine (steered by its own `safaridriver`), Chromium and
Firefox. Playwright's WebKit takes Safari's place in a second call, for comparison.

- `conduct.ts`: the call and its steps; it says after each step who really heard and saw whom. `story.txt` is the whole story.
- `gate.ts`: hands everything on to the server and puts `page.ts` in front of the app's scripts, in every browser alike.
- `page.ts`: twice a second every page sends what it plays per speaker (energy, and whether the player runs) and a small copy of
  each picture. No question from outside, no click: either could let a browser play what it would have held back.
- `judge.ts`: makes "heard from 1.2 s, longest gap 3 s" of the readings.

`steps.json` names the steps of a call; `hidden-lab` and `plain-lab` are pages without the app that show which way of playing a
new voice works while the tab is in the background. `plain-safari` starts a Safari without its driver, because the driver
switches off the rule that sound needs a click.

`.github/workflows/real-safari.yml` runs it, only on its own branch, in one macOS job. `[try]` in the commit message runs it on
Linux with Chromium in Safari's place, `[webkit]` adds the call with Playwright's WebKit.
`node e2e/real-safari/judge.ts <folder>` judges the readings of a finished call again.
