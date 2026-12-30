# Calls over a bad link

Two tools measure how a call behaves on a lossy, slow or bursty link without
touching the machine's network settings (no pf, no dummynet).

## The simulation (every test run)

`internal/sfu/netsim_test.go` drives the real layered viewer tracks and the
layer adapter on a fake clock: 20 viewers on one three-layer share with loss,
jitter, bandwidth drops, a publisher that goes silent and a lossy uplink. It
checks that each viewer's stream stays one continuous stream (no repeated or
backward sequence numbers or timestamps), that a recovered link climbs back
to the best layer, and that no goroutine outlives the share.
`internal/sfu/adapt_noise_test.go` checks that a viewer who stepped down comes
back on a link with steady random loss of up to 1 percent.

## Real browsers behind a UDP relay (on demand)

`e2e/tests/netsim-layers.spec.ts` shares a screen in three layers from one
browser and watches it from two: viewer A through `e2e/netsim/relay.ts`, a
userspace UDP relay with loss, burst loss, delay, jitter and a rate limit,
viewer B directly. The spec rewrites the ICE candidates of A so that both
directions go through the relay and writes one JSON line per second (received
layer, freezes, keyframe and NACK counts, bytes, audio concealment) to the
file named by `NETSIM_OUT`.

    NETSIM=1 NETSIM_OUT=/tmp/netsim.jsonl NETSIM_SCENARIOS=loss1,loss2 \
      E2E_ONLY="--project=chromium netsim-layers" e2e/run.sh

Without `NETSIM=1` the spec skips itself. Run it on a quiet machine: the
encoder of three 720p layers starves under load and the adaptation follows.

## What a viewer gets of a shared screen (on demand)

`e2e/tests/share-quality.spec.ts` shares a moving 1440p60 scene and prints,
second by second, what the viewer gets (size, frames, bitrate, freezes) and what
the sharer's browser says about it (encoder, limit, estimate), with the load
average beside it. `SHARE_CASES` picks the cases (`default`, `gaming`,
`macbook`, ...); a suffix puts one side behind the relay: `+line` (30 ms round
trip, jitter), `+loss` (1 % on the way to the viewer), `+uloss` (on the way from
the sharer), `+up2000` (an uplink of 2000 kbit/s). `SHARE_CHANNEL=chrome` uses
Chrome, which has the hardware encoder Chromium lacks.

    SHARE_QUALITY=1 SHARE_CASES=default,gaming+line SHARE_CHANNEL=chrome \
      E2E_ONLY="--project=chromium share-quality" e2e/run.sh
