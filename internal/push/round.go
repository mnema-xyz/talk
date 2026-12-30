package push

import (
	"context"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/mention"
)

// RoundKind says what a push of a "Who's in?" (internal/round) is about.
type RoundKind string

const (
	RoundReady     RoundKind = "ready"      // enough are in, or the asker goes ahead
	RoundSoon      RoundKind = "soon"       // the reminder, while enough are in
	RoundMissing   RoundKind = "missing"    // the reminder to the asker, while some are missing
	RoundTooFew    RoundKind = "too_few"    // it ended without enough
	RoundCalledOff RoundKind = "called_off" // the asker called it off, or its message is gone
)

// Round is one push about a round to one member. The caller has decided that
// the member may know of it.
type Round struct {
	Kind RoundKind
	ID   uuid.UUID
	// ChannelID and MessageID open the card; nil once they were deleted.
	ChannelID *uuid.UUID
	MessageID *uuid.UUID
	// Question is what the asker wrote; empty once the message was deleted.
	Question string
	// Talk is the name of the Talk it happens in; empty for none, and for one
	// this member may not see.
	Talk  string
	Start time.Time
	// In is how many said yes, Missing how many are still missing (RoundMissing).
	In, Missing int
}

// roundTTL is how long an offline device can still get the push; a push that
// says when it starts waits no longer than until then.
const (
	roundTTL    = time.Hour
	roundMinTTL = 5 * time.Minute
)

// SendRound pushes r to the member's devices, unless their presence is quiet
// (do not disturb, focus) or the channel is muted for them.
func (s *Service) SendRound(ctx context.Context, user uuid.UUID, r Round) error {
	if s == nil || s.Sender == nil {
		return nil
	}
	s.init()
	if held, err := s.eventQuiet(ctx, user, r.ChannelID); err != nil || held {
		return err
	}
	now := s.Now()
	names := mentionedNames(ctx, s.DB, r.Question)
	opts := Options{TTL: roundTTL, Urgent: true, Topic: topic(r.ID, false), Timeout: sendTimeout}
	if r.Kind == RoundReady || r.Kind == RoundSoon {
		opts.TTL = min(roundTTL, max(roundMinTTL, r.Start.Sub(now)))
	}
	err := s.pushToMember(ctx, user, opts, func(locale string, preview bool) Payload {
		shown := r
		shown.Question = mention.Rewrite(r.Question, names.labels(locale))
		return buildRound(shown, locale, preview, now)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // the account was disabled meanwhile
	}
	return err
}

// buildRound composes the push. What members wrote, the question and the name
// of the Talk, stands in quotation marks and only when previews are allowed:
// the sentences around it are the system's.
func buildRound(r Round, locale string, preview bool, now time.Time) Payload {
	p := Payload{
		Version: 1, Type: typeMessage, Tag: "round:" + r.ID.String(),
		Timestamp: now.UnixMilli(), Title: text(locale, "round"),
	}
	// A channel without a message would open the Talk view (web/src/sw/push.ts,
	// openTarget). Without either, a click opens the app where it was.
	if r.MessageID != nil {
		p.ChannelID, p.MessageID = r.ChannelID, r.MessageID
	}
	if line := stripQuotes(plainLine(r.Question, locale)); preview && line != "" {
		p.Title = fmt.Sprintf(text(locale, "round_question"), line)
	}
	switch r.Kind {
	case RoundReady:
		// Enough after the start (it was asked for now) means that it starts now.
		p.Body = text(locale, "round_ready") + " " + startsIn(locale, max(0, r.Start.Sub(now)))
	case RoundSoon:
		p.Body = startsIn(locale, r.Start.Sub(now))
	case RoundMissing:
		if r.In == 0 { // with nobody in, the asker cannot go ahead
			p.Body = text(locale, "round_nobody")
			break
		}
		p.Body = counted(locale, "round_missing", r.Missing)
	case RoundTooFew:
		p.Body = text(locale, "round_too_few")
	default:
		p.Body = text(locale, "round_called_off")
	}
	if name := stripQuotes(r.Talk); preview && name != "" && (r.Kind == RoundReady || r.Kind == RoundSoon) {
		p.Body += " " + fmt.Sprintf(text(locale, "round_talk"), name)
	}
	return p
}

// startsIn says when it starts: a push has no time zone of the member's to
// name a clock time in.
func startsIn(locale string, in time.Duration) string {
	minutes := int(math.Round(in.Minutes()))
	switch {
	case minutes <= -5:
		return text(locale, "round_started")
	case minutes <= 0:
		return text(locale, "round_now")
	case minutes < 90 && minutes != 60:
		return counted(locale, "round_minutes", minutes)
	case minutes < 36*60:
		return counted(locale, "round_hours", int(math.Round(float64(minutes)/60)))
	}
	return counted(locale, "round_days", int(math.Round(float64(minutes)/(24*60))))
}

// counted is the text of key for n, with a sentence of its own for one.
func counted(locale, key string, n int) string {
	if n == 1 {
		return text(locale, key+"_one")
	}
	return fmt.Sprintf(text(locale, key), n)
}
