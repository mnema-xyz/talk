# Manual test: real 4K at 60 FPS screen sharing

DO-NOT-PUBLISH-UNTIL-OWNER-FILLS-PLACEHOLDERS

Status: prepared by the fact-check. The owner reports having tested real 4K/60 screen
sharing by hand with friends and that it worked. Nothing below is a recorded result
until the placeholders are filled in by the person who ran the test. The published
text (README, doc/product-status.md, the website) still says that real 4K/60 capture is
not verified, and stays so until then.

## Record of the run

| Item | Value |
|---|---|
| Date | <DATE> |
| Server version | <SERVER VERSION> |
| Sharer: machine and CPU | <HARDWARE> |
| Sharer: GPU and encoder used (hardware or software) | <GPU> |
| Sharer: operating system | <OS> |
| Sharer: browser and version, or desktop client version | <BROWSER OR DESKTOP CLIENT VERSION> |
| Capture: resolution and frame rate shown in the connection details | <e.g. 3840x2160 at 60 FPS, confirmed how?> |
| Network: sharer uplink, server location, direct or relay | <NETWORK> |
| Number of viewers, and their layer (Source or Auto) | <NUMBER OF VIEWERS> |
| Duration | <DURATION> |
| Observed: frame rate and resolution the viewers received | <OBSERVED> |
| Problems seen | <PROBLEMS or none> |

## Steps

1. Start a Talk on the server named above, sign in as sharer and as at least one viewer.
2. Share a 4K display; pick the source layer. Open the connection details and note the
   captured resolution and frame rate.
3. Watch on each viewer at Source; note the received resolution and frame rate.
4. Keep it running for the stated duration.

## Replacement wording (use only after the table is filled in and the owner agrees)

Replace "Our tests use synthetic capture, not real 4K/60 hardware." (README) and "real 4K/60
capture is not yet verified" (website, EN and DE, `src/content/*/features.md`, `src/i18n/*.ts`;
doc/product-status.md "What 1.x does not claim" and "Not covered by these tests") with:

> Real 4K at 60 FPS screen sharing was tested by hand on <DATE> (server <SERVER VERSION>,
> <HARDWARE>, <GPU>, <OS>, <BROWSER OR DESKTOP CLIENT VERSION>, <NETWORK>, <NUMBER OF VIEWERS>
> viewers). The automated tests still use synthetic capture, and the result depends on your
> hardware and network.

Also update `msch128/msch128` ("4K60 screen sharing") to the same wording.
