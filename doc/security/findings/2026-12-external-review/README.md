# Findings of the 2026-12-22 external review

A reviewer outside the project ran the app, its tests and the published image
and handed over a list of findings. Each one was treated as a claim: the
project re-checked what it could (the simulator, the code) and says for every
statement how it is known. A finding file here follows the format of the
[2026-11 hunt](../2026-11-hunt/README.md): claim, property, trigger, the smallest
case, effect, what was not shown and the fix.

A finding is published together with its fix, as a fixed finding. While a finding
is open it is kept private, because its description would tell everybody how to
trigger it while nobody can defend against it. The severity scale is the hunt's
(S1 the worst, N no defect today; see its README). Statements are labelled:
**measured** (seen in a real browser, a test run or on the live site),
**simulated** (seen with the project's own `MediaGroup` on a fake clock),
**read** (follows from the code at the cited place) or **inferred** (a
conclusion nobody has tested). Numbers of the external review that the project
did not rerun are named as such.

| File | Severity | Subject | Checked by |
|---|---|---|---|
| [er-2026-12-01](er-2026-12-01.md) | S2, fixed | two members of a Talk that reload together while a third stays split it into two media groups that cannot hear each other for about 21 minutes | found by the external review in a browser (numbers reported, not rerun); reproduced in the simulator by the project (1283, 1283 and 1308 s at `d2dc1a45`); no separate refuter before the fix, the fix has its own review |
