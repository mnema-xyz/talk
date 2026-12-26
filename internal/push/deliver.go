package push

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/metrics"
	"github.com/mnema-xyz/talk/v4/internal/safego"
)

// sendLoop sends what q hands out until ctx ends, each push on a goroutine of
// its own; q bounds how many there are.
func (s *Service) sendLoop(ctx context.Context, q *sendQueue, wg *sync.WaitGroup) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-q.ready:
			if j, ok := q.take(); ok {
				safego.GoWaited(wg, "push_send", safego.Crash, func() {
					defer q.done(j)
					s.deliver(ctx, q, j)
				})
			}
		}
	}
}

// queue hands one job per device to the ordinary senders.
func (s *Service) queue(targets []target, body []byte, opts Options) {
	for _, t := range targets {
		addTo(s.jobs, job{target: t, payload: body, opts: opts})
	}
}

// queueInstead hands one job per device to q and drops what these jobs make
// outdated in the other queue.
func (s *Service) queueInstead(q, other *sendQueue, targets []target, body []byte, opts Options) {
	for _, t := range targets {
		j := job{target: t, payload: body, opts: opts}
		metrics.PushDeliveries.With("dropped").Add(uint64(other.replace(j)))
		addTo(q, j)
	}
}

// addTo queues j and counts the push a full queue drops.
func addTo(q *sendQueue, j job) {
	if !q.add(j) {
		metrics.PushDeliveries.With("dropped").Inc()
	}
}

// topic collapses pushes of one channel that wait for an offline device (RFC
// 8030 section 5.4): only the newest is delivered. Mentions have their own
// topic so a later plain message never replaces one.
func topic(channel uuid.UUID, mention bool) string {
	label := channel.String()
	if mention {
		label += ":mention"
	}
	sum := sha256.Sum256([]byte(label))
	return base64.RawURLEncoding.EncodeToString(sum[:16])
}

// deliver sends one job and records what came of it. After a temporary refusal
// it goes back to its queue once; the sender does not wait for it.
func (s *Service) deliver(ctx context.Context, q *sendQueue, j job) {
	res, cut := s.send(ctx, q, j)
	if cut {
		again(q, j, 0)
		return
	}
	if res.Outcome == Retry && !j.retried {
		wait := s.RetryWait
		if wait <= 0 {
			wait = retryWait
		}
		j.retried = true
		again(q, j, min(max(res.RetryAfter, wait), maxRetryDelay))
		return
	}
	s.record(ctx, j.target.id, res)
}

// errNoLateSender ends a push that is overdue while every late sender is taken.
var errNoLateSender = errors.New("no late sender is free")

// send sends j. A push without an answer after answerWithin leaves the
// ordinary senders to the others. When there is no place for it among the late
// ones it is cut short, to be sent again when there is.
func (s *Service) send(ctx context.Context, q *sendQueue, j job) (res Result, cut bool) {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	start := time.Now()
	overdue := safego.AfterFunc("push_overdue", answerWithin, safego.Crash, func() {
		if !q.overdue(j) {
			cancel(errNoLateSender)
		}
	})
	res = s.Sender.Send(ctx, j.target, j.payload, j.opts)
	overdue.Stop()
	if time.Since(start) < answerWithin {
		q.inTime(j)
	}
	return res, res.Outcome == Failed && errors.Is(context.Cause(ctx), errNoLateSender)
}

// again queues j once more and counts it when a newer push made it outdated.
func again(q *sendQueue, j job, wait time.Duration) {
	if !q.addLater(j, wait) {
		metrics.PushDeliveries.With("dropped").Inc()
	}
}

// record keeps the subscription's books: delivered resets the failure count,
// gone removes it, a refusal counts toward its removal. A push service that is
// in trouble (a temporary refusal, or no answer) says little about the
// subscription, so that counts once per failurePause however many pushes fail.
func (s *Service) record(ctx context.Context, id uuid.UUID, res Result) {
	metrics.PushDeliveries.With(string(res.Outcome)).Inc()
	var err error
	switch res.Outcome {
	case Delivered:
		s.failures.forget(id)
		err = recordSuccess(ctx, s.DB, id)
	case Gone:
		s.failures.forget(id)
		err = recordGone(ctx, s.DB, id)
	default:
		slog.Debug("push: not delivered", "subscription", id, "outcome", res.Outcome, "reason", res.Reason)
		if res.Outcome == Rejected || s.failures.counts(id, s.Now()) {
			err = recordFailure(ctx, s.DB, id)
		}
	}
	if err != nil && ctx.Err() == nil {
		slog.Warn("push: record result", "subscription", id, "err", err)
	}
}
