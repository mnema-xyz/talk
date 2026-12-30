package round

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/chat/messages"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

const (
	// MaxText bounds the question, in characters.
	MaxText = 300
	// MaxNeeded bounds how many a round can ask for besides the asker.
	MaxNeeded = 50

	// The limits are counted in the table, so deleting a message or a restart
	// gives nothing back.
	createsPerWindow = 3
	createWindow     = 10 * time.Minute
	openPerMember    = 3
	openPerChannel   = 10

	// A round starts between now and startAhead, by the server's clock.
	// startSlack forgives a page whose clock runs a little off.
	startAhead = 7 * 24 * time.Hour
	startSlack = 5 * time.Minute
)

var (
	errStart       = httpx.ErrInvalidInput("a round starts between now and 7 days from now")
	errGoneFirst   = httpx.ErrConflict("this channel deletes its messages before the round would start: pick an earlier time")
	errTooOften    = httpx.NewAPIError(http.StatusTooManyRequests, httpx.CodeRateLimited, "you asked 3 rounds within 10 minutes: try again later")
	errMemberLimit = httpx.ErrConflict("you have 3 open rounds already")
	errChannelFull = httpx.ErrConflict("this channel has 10 open rounds already")
)

// Input is a round to create.
type Input struct {
	Text  string
	Start time.Time
	// Needed is how many besides the asker make it enough.
	Needed int
	// TalkID is where it happens; nil names no Talk.
	TalkID *uuid.UUID
}

func (in Input) clean() (Input, error) {
	text, err := httpx.CleanText("text", in.Text, MaxText, true)
	if err != nil {
		return in, err
	}
	if in.Needed < 1 || in.Needed > MaxNeeded {
		return in, httpx.ErrInvalidInput("needed must be between 1 and 50")
	}
	in.Text = text
	return in, nil
}

// Create asks a round in the channel as user and announces its message like
// any other. It needs what sending a message there needs, so slow mode,
// waiting times, automod and the mention rules hold.
func (s *Service) Create(ctx context.Context, user *auth.User, channel uuid.UUID, in Input) (*core.Message, error) {
	c, err := in.clean()
	if err != nil {
		return nil, err
	}
	send, err := messages.SendContextFor(s.Perms, auth.WithUser(ctx, user), channel, perm.SendMessages)
	if err != nil {
		return nil, err
	}
	if err := s.checkPlace(ctx, user, channel, c.TalkID); err != nil {
		return nil, err
	}
	msg, err := messages.InsertStoredMessage(send, s.DB, s.Online, messages.NewMessage{ChannelID: channel, UserID: user.ID, Content: c.Text},
		func(tx pgx.Tx, messageID uuid.UUID) error { return insert(send, tx, user.ID, channel, messageID, c) })
	if err != nil {
		return nil, err
	}
	s.Events.BroadcastChannel(channel, (*core.MessageCreate)(msg))
	messages.MarkReadAfterSend(ctx, s.DB, s.Events, msg)
	return msg, nil
}

// checkPlace refuses who is no member, a channel that takes no round, and a
// Talk the asker cannot join. A Talk hidden from them answers like none.
func (s *Service) checkPlace(ctx context.Context, user *auth.User, channel uuid.UUID, talk *uuid.UUID) error {
	if err := requireMember(ctx, s.DB, user.ID); err != nil {
		return err
	}
	kind, direct, _, err := place(ctx, s.DB, channel)
	if err != nil {
		return err
	}
	if direct || (kind != core.ChannelTypeText && kind != core.ChannelTypeVoice) {
		return errPlace
	}
	if talk == nil {
		return nil
	}
	rights, err := s.Perms.Channel(ctx, user.Subject(), *talk)
	if err != nil {
		return err
	}
	if !rights.Has(perm.ViewChannel | perm.Connect) {
		return errNoTalk
	}
	kind, direct, lobby, err := place(ctx, s.DB, *talk)
	if errors.Is(err, core.ErrChannelNotFound) || (err == nil && (direct || lobby || kind != core.ChannelTypeVoice)) {
		return errNoTalk
	}
	return err
}

// place is what a channel is: its type, whether it belongs to a direct message
// (the conversation itself or its call), and whether it is a lobby.
func place(ctx context.Context, q db.Querier, channel uuid.UUID) (kind core.ChannelType, direct, lobby bool, err error) {
	err = q.QueryRow(ctx, `SELECT type, type = 'dm' OR dm_id IS NOT NULL, is_lobby FROM channels WHERE id = $1`, channel).Scan(&kind, &direct, &lobby)
	if errors.Is(err, pgx.ErrNoRows) {
		return kind, direct, lobby, core.ErrChannelNotFound
	}
	if err != nil {
		return kind, direct, lobby, fmt.Errorf("load channel of a round: %w", err)
	}
	return kind, direct, lobby, nil
}

// insert stores the round of a message created in tx, within the limits.
//
// The counting needs no lock of its own: storing the message holds the
// channel's row and, through the count of the author's messages, the author's
// row until the commit. So the rounds of one channel, and those of one member,
// are counted one after the other (TestManyAtOnceStayWithinTheLimits).
func insert(ctx context.Context, tx pgx.Tx, user, channel, messageID uuid.UUID, c Input) error {
	if err := checkLimits(ctx, tx, user, channel); err != nil {
		return err
	}
	if err := checkKept(ctx, tx, channel, c.Start); err != nil {
		return err
	}
	// A start a moment in the past is a page asking for "now".
	tag, err := tx.Exec(ctx, `
		INSERT INTO rounds (message_id, channel_id, created_by, talk_id, needed, start_time)
		SELECT $1, $2, $3, $4, $5, GREATEST($6::timestamptz, clock_timestamp())
		WHERE $6::timestamptz BETWEEN clock_timestamp() - make_interval(secs => $7) AND clock_timestamp() + make_interval(secs => $8)`,
		messageID, channel, user, c.TalkID, c.Needed, c.Start, startSlack.Seconds(), (startAhead + startSlack).Seconds())
	if err != nil {
		return fmt.Errorf("insert round: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errStart
	}
	return nil
}

func checkLimits(ctx context.Context, tx pgx.Tx, user, channel uuid.UUID) error {
	var recent, open, here int
	err := tx.QueryRow(ctx, `
		SELECT COUNT(*) FILTER (WHERE created_at > clock_timestamp() - make_interval(secs => $2)),
		       COUNT(*) FILTER (WHERE `+core.RoundOpenSQL+`),
		       (SELECT COUNT(*) FROM rounds WHERE channel_id = $3 AND `+core.RoundOpenSQL+`)
		FROM rounds WHERE created_by = $1`, user, createWindow.Seconds(), channel).Scan(&recent, &open, &here)
	switch {
	case err != nil:
		return fmt.Errorf("count rounds: %w", err)
	case recent >= createsPerWindow:
		return errTooOften
	case open >= openPerMember:
		return errMemberLimit
	case here >= openPerChannel:
		return errChannelFull
	}
	return nil
}

// checkKept refuses a start that the message of the round would not live to
// see, because the channel deletes messages of that age. A period that is set
// or shortened later ends the round with its message, like any deletion.
func checkKept(ctx context.Context, tx pgx.Tx, channel uuid.UUID, start time.Time) error {
	var gone bool
	err := tx.QueryRow(ctx, `
		SELECT hours > 0 AND scope = $3 AND $2::timestamptz > clock_timestamp() + make_interval(hours => hours)
		FROM (SELECT `+core.AutoDeleteSQL("c")+` FROM channels c WHERE c.id = $1) a(hours, scope, follows)`,
		channel, start, core.AutoDeleteScopeAll).Scan(&gone)
	if err != nil {
		return fmt.Errorf("read auto-delete for a round: %w", err)
	}
	if gone {
		return errGoneFirst
	}
	return nil
}
