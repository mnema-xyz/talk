package voicetext

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// The states a member is told. The table has two more (see the migration):
// running reads as waiting, removed reads as none.
const (
	StateWaiting = "waiting" // asked, the live event follows
	StateDone    = "done"    // here is the text
	StateNone    = "none"    // there is no text for this message, for ever
	StateLater   = "later"   // it could not be made now; ask again later
)

// Answer is what POST /api/media/{id}/voice-text returns.
type Answer struct {
	State string `json:"state"`
	Text  string `json:"text,omitempty"`
}

func tooMany(msg string) error {
	return httpx.NewAPIError(http.StatusTooManyRequests, httpx.CodeRateLimited, msg)
}

// ask returns what there is for the file, and queues it for user when there
// is nothing yet. The queue is counted and written under one lock, so askers
// who come at once cannot pass the limits together.
func (s *Service) ask(ctx context.Context, media, user uuid.UUID) (answer Answer, err error) {
	err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('mnema.voice_texts', 0))`); err != nil {
			return err
		}
		var found bool
		if answer, found, err = lookUp(ctx, tx, media); err != nil || found {
			return err
		}
		return enqueue(ctx, tx, media, user, &answer)
	})
	return answer, err
}

func lookUp(ctx context.Context, tx pgx.Tx, media uuid.UUID) (Answer, bool, error) {
	var state, text string
	err := tx.QueryRow(ctx, `SELECT state, COALESCE(text, '') FROM voice_texts WHERE media_id = $1`, media).Scan(&state, &text)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return Answer{}, false, nil
	case err != nil:
		return Answer{}, false, err
	case state == "done":
		return Answer{State: StateDone, Text: text}, true, nil
	case state == "waiting" || state == "running":
		return Answer{State: StateWaiting}, true, nil
	}
	return Answer{State: StateNone}, true, nil
}

func enqueue(ctx context.Context, tx pgx.Tx, media, user uuid.UUID, answer *Answer) error {
	var mine, all int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FILTER (WHERE asked_by = $1), COUNT(*)
		FROM voice_texts WHERE state IN ('waiting', 'running')`, user).Scan(&mine, &all); err != nil {
		return fmt.Errorf("count voice texts: %w", err)
	}
	if mine >= waitingPerMember {
		return tooMany("you are already waiting for two texts of voice messages")
	}
	if all >= waitingInAll {
		return tooMany("too many voice messages are waiting for their text, try again later")
	}
	// The share lock holds off a removal of the file until this is committed,
	// so no row is left for a removed one.
	tag, err := tx.Exec(ctx, `INSERT INTO voice_texts (media_id, state, asked_by)
		SELECT id, 'waiting', $2 FROM media WHERE id = $1 AND NOT is_deleted FOR SHARE
		ON CONFLICT (media_id) DO NOTHING`, media, user)
	if err != nil {
		return fmt.Errorf("queue voice text: %w", err)
	}
	if tag.RowsAffected() == 1 {
		*answer = Answer{State: StateWaiting}
		return nil
	}
	// The author removed it, or the file went, between the two statements.
	found, ok, err := lookUp(ctx, tx, media)
	if err == nil && !ok {
		err = httpx.ErrNotFound("media not found")
	}
	*answer = found
	return err
}

// remove leaves a row that says so: nobody can ask for this file again.
// changed is false when it was removed already, so nobody is told twice.
func (s *Service) remove(ctx context.Context, media uuid.UUID) (changed bool, err error) {
	tag, err := s.DB.Exec(ctx, `INSERT INTO voice_texts (media_id, state)
		SELECT id, 'removed' FROM media WHERE id = $1 AND NOT is_deleted FOR SHARE
		ON CONFLICT (media_id) DO UPDATE SET state = 'removed', text = NULL, asked_by = NULL, made_at = now()
		WHERE voice_texts.state <> 'removed'`, media)
	if err != nil {
		return false, fmt.Errorf("remove voice text: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

// voiceFile is a file of the queue whose message still exists.
type voiceFile struct {
	key                        string
	size                       int64
	channel, message, uploader uuid.UUID
}

// liveVoice joins a voice_texts row v to its file and message, as long as
// both are there to be read.
var liveVoice = `md.id = v.media_id AND NOT md.is_deleted AND md.voice_ms IS NOT NULL AND md.channel_id IS NOT NULL
	AND m.id = md.message_id AND ` + core.LiveSQL("m")

func (s *Service) file(ctx context.Context, media uuid.UUID) (voiceFile, error) {
	var f voiceFile
	err := s.DB.QueryRow(ctx, `SELECT md.s3_key, md.size_bytes, md.channel_id, md.message_id, md.uploader_id
		FROM voice_texts v, media md, messages m WHERE v.media_id = $1 AND `+liveVoice, media).
		Scan(&f.key, &f.size, &f.channel, &f.message, &f.uploader)
	return f, err
}

// announce tells the members who see the channel. The event goes to no
// webhook, bot, push or guest: none of them knows it.
func (s *Service) announce(ctx context.Context, media uuid.UUID, state, text string) {
	var channel, message uuid.UUID
	err := s.DB.QueryRow(ctx, `SELECT md.channel_id, md.message_id FROM media md, messages m
		WHERE md.id = $1 AND NOT md.is_deleted AND md.channel_id IS NOT NULL AND m.id = md.message_id AND `+core.LiveSQL("m"), media).
		Scan(&channel, &message)
	if err != nil {
		return // gone: there is nobody to tell
	}
	s.Events.BroadcastChannel(channel, wire.VoiceText{ChannelID: channel, MessageID: message, MediaID: media, State: state, Text: text})
}
