package voicetext

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/automod"
	"github.com/mnema-xyz/talk/v4/internal/media"
	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

// storeTimeout bounds writing down how a job ended, also while shutting down.
const storeTimeout = 10 * time.Second

// next is what the worker does after a step.
type next int

const (
	goOn  next = iota // there may be more
	rest              // the queue is empty: wait to be asked
	pause             // something did not work: wait, asked or not
)

// Run works the queue, one job at a time, until ctx ends. A job that runs
// then is put back without losing a try.
func (s *Service) Run(ctx context.Context) {
	defer close(s.stopped)
	wait := s.Timing.Pause
	for ctx.Err() == nil {
		switch s.step(ctx) {
		case goOn:
			wait = s.Timing.Pause
		case rest:
			sleep(ctx, s.Timing.Idle, s.wake)
		case pause:
			sleep(ctx, wait, nil)
			wait = min(2*wait, s.Timing.MaxPause)
		}
	}
}

func sleep(ctx context.Context, d time.Duration, wake <-chan struct{}) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	case <-wake:
	}
}

func (s *Service) step(ctx context.Context) next {
	if err := s.recover(ctx); err != nil {
		return s.broken(ctx, err)
	}
	var id uuid.UUID
	var tries int
	err := s.DB.QueryRow(ctx, `UPDATE voice_texts SET state = 'running', tries = tries + 1
		WHERE media_id = (SELECT media_id FROM voice_texts WHERE state = 'waiting'
			ORDER BY made_at, media_id LIMIT 1 FOR UPDATE SKIP LOCKED)
		RETURNING media_id, tries`).Scan(&id, &tries)
	if errors.Is(err, pgx.ErrNoRows) {
		return rest
	}
	if err != nil {
		return s.broken(ctx, err)
	}
	return s.work(ctx, id, tries)
}

func (s *Service) broken(ctx context.Context, err error) next {
	if ctx.Err() == nil {
		slog.Warn("voice text: the queue cannot be worked", "err", err)
	}
	return pause
}

// recover puts back what a server that was stopped hard, or could not write,
// left running. This worker runs no job now, so nothing else is.
func (s *Service) recover(ctx context.Context) error {
	rows, err := s.DB.Query(ctx, `UPDATE voice_texts SET
			state = CASE WHEN tries >= $1 THEN 'none' ELSE 'waiting' END,
			asked_by = CASE WHEN tries >= $1 THEN NULL ELSE asked_by END
		WHERE state = 'running' RETURNING media_id, state`, maxTries)
	if err != nil {
		return err
	}
	var id uuid.UUID
	var state string
	var over []uuid.UUID
	_, err = pgx.ForEachRow(rows, []any{&id, &state}, func() error {
		if state == "none" {
			over = append(over, id)
		}
		return nil
	})
	for _, id := range over {
		s.announce(ctx, id, StateNone, "")
	}
	return err
}

// work does one claimed job.
func (s *Service) work(ctx context.Context, id uuid.UUID, tries int) next {
	file, err := s.file(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		// The message ended and is not swept yet.
		return s.write(ctx, `DELETE FROM voice_texts WHERE media_id = $1 AND state = 'running'`, id)
	}
	if err != nil {
		s.putBack(ctx, id)
		return s.broken(ctx, err)
	}
	sound, err := s.read(ctx, file)
	switch {
	case media.IsMissingObject(err) || len(sound) > voicefile.MaxBytes:
		return s.settle(ctx, id, "")
	case err != nil:
		return s.unreached(ctx, id, "storage")
	}
	res := s.program.transcribe(ctx, s.Timing.Job, sound)
	switch res.kind {
	case answered:
		return s.judge(ctx, id, file, res.text)
	case unreachable:
		return s.unreached(ctx, id, res.reason)
	}
	return s.failed(ctx, id, tries, res.reason)
}

func (s *Service) read(ctx context.Context, file voiceFile) ([]byte, error) {
	body, err := s.Store.GetObjectFrom(ctx, file.key, 0)
	if err != nil {
		return nil, err
	}
	defer body.Close()
	return io.ReadAll(io.LimitReader(body, voicefile.MaxBytes+1))
}

// judge asks automod. Words that could not be typed are not shown either.
func (s *Service) judge(ctx context.Context, id uuid.UUID, file voiceFile, text string) next {
	s.downSince = time.Time{}
	if text != "" {
		refused, err := s.Automod.Refuses(ctx, automod.Post{ChannelID: file.channel, UserID: file.uploader, Content: text})
		if err != nil {
			return s.unreached(ctx, id, "automod")
		}
		if refused {
			text = ""
		}
	}
	return s.settle(ctx, id, text)
}

// settle ends a job: the text, or none. Nothing is stored for a file or a
// message that went while the program ran.
func (s *Service) settle(ctx context.Context, id uuid.UUID, text string) next {
	state := StateDone
	if text == "" {
		state = StateNone
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), storeTimeout)
	defer cancel()
	tag, err := s.DB.Exec(ctx, `UPDATE voice_texts v SET state = $2, text = NULLIF($3, ''), asked_by = NULL, made_at = now()
		FROM media md, messages m WHERE v.media_id = $1 AND v.state = 'running' AND `+liveVoice, id, state, text)
	if err != nil {
		return s.broken(ctx, err)
	}
	if tag.RowsAffected() == 1 {
		s.announce(ctx, id, state, text)
	}
	return goOn
}

// failed counts a run of the program that gave no answer. The second one is
// the last; the first goes to the end of the queue.
func (s *Service) failed(ctx context.Context, id uuid.UUID, tries int, reason string) next {
	s.downSince = time.Time{}
	slog.Warn("voice text: the program failed", "media", id, "reason", reason, "try", tries)
	if tries >= maxTries {
		s.settle(ctx, id, "")
	} else {
		s.write(ctx, `UPDATE voice_texts SET state = 'waiting', made_at = now() WHERE media_id = $1 AND state = 'running'`, id)
	}
	return pause
}

// putBack returns a job that did not run: it costs no try, and goes to the end
// of the queue, so one file that cannot be read holds up nobody.
func (s *Service) putBack(ctx context.Context, id uuid.UUID) {
	s.write(ctx, `UPDATE voice_texts SET state = 'waiting', tries = tries - 1, made_at = now() WHERE media_id = $1 AND state = 'running'`, id)
}

func (s *Service) unreached(ctx context.Context, id uuid.UUID, reason string) next {
	s.putBack(ctx, id)
	if ctx.Err() != nil {
		return pause
	}
	slog.Warn("voice text: not now", "reason", reason)
	if s.downSince.IsZero() {
		s.downSince = time.Now()
	} else if time.Since(s.downSince) >= s.Timing.GiveUp {
		s.dropWaiting(ctx)
		s.downSince = time.Time{}
	}
	return pause
}

// dropWaiting empties a queue that nothing works, so that no member waits for
// ever and the limits are free again.
func (s *Service) dropWaiting(ctx context.Context) {
	rows, err := s.DB.Query(ctx, `DELETE FROM voice_texts WHERE state = 'waiting' RETURNING media_id`)
	if err != nil {
		s.broken(ctx, err)
		return
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		s.broken(ctx, err)
		return
	}
	for _, id := range ids {
		s.announce(ctx, id, StateLater, "")
	}
}

func (s *Service) write(ctx context.Context, sql string, id uuid.UUID) next {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), storeTimeout)
	defer cancel()
	if _, err := s.DB.Exec(ctx, sql, id); err != nil {
		return s.broken(ctx, err)
	}
	return goOn
}
