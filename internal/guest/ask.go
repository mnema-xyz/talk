package guest

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// "Ask me": whoever comes through a link that asks waits until a member lets
// them in. Members who may answer have the question on their screens; the one
// who waits learns nothing about who that is, or whether anybody is.

// Members tells members about questions (implemented by the WebSocket hub).
type Members interface {
	OnlineUserIDs() []uuid.UUID
	SendToUsers(ids []uuid.UUID, ev events.Event)
}

// errAsk ends the transaction of an entry through a link that asks: nothing is
// stored until somebody says yes.
var errAsk = errors.New("this link asks")

var errNoQuestion = httpx.ErrNotFound("nobody waits for this answer any more")

// ask puts somebody who passed the checks of the door into the waiting place.
func (a *API) ask(ctx context.Context, e entry, l Link) (handle string, err error) {
	handle, q, err := a.waiting.add(e, l, func() error {
		if ok, retry := a.doors.asks.TryAllow(e.address); !ok {
			return tooMany(retry)
		}
		if ok, retry := a.doors.asksAtLink.TryAllow(l.ID.String()); !ok {
			a.doors.asks.Refund(e.address)
			return tooMany(retry)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	return handle, a.tellMembers(ctx, &q)
}

// mayAnswer reports whether a member may let people in through a link right
// now: whoever could make it, and for a Talk is in it.
func (a *API) mayAnswer(snap *perm.Snapshot, id uuid.UUID, l *Link) bool {
	if l.Scope == perm.GuestTalk && (a.Rooms == nil || !slices.Contains(a.Rooms.VoiceMembers(l.ChannelID), id)) {
		return false
	}
	return snap.MayShare(perm.Subject{ID: id}, l.forPerm())
}

// tellMembers shows an open question to everybody who may answer it now, and
// takes it from the screens of those who may not any more.
func (a *API) tellMembers(ctx context.Context, q *question) error {
	if a.Members == nil || !a.waiting.tellNow(q.id) {
		return nil
	}
	snap, err := a.Perms.Snapshot(ctx)
	if err != nil {
		return err
	}
	var to []uuid.UUID
	for _, id := range a.Members.OnlineUserIDs() {
		if a.mayAnswer(snap, id, &q.link) {
			to = append(to, id)
		}
	}
	a.waiting.tell(q.id, to, a.sendQuestion)
	return nil
}

func (a *API) sendQuestion(q question, before []uuid.UUID) {
	if a.Members == nil {
		return
	}
	if len(q.told) > 0 {
		a.Members.SendToUsers(q.told, wire.GuestRequest{ID: q.id, Name: q.entry.name, Scope: string(q.link.Scope), ChannelID: q.link.ChannelID, PostID: q.link.PostID})
	}
	if over := slices.DeleteFunc(slices.Clone(before), func(id uuid.UUID) bool { return slices.Contains(q.told, id) }); len(over) > 0 {
		a.Members.SendToUsers(over, wire.GuestRequestDone{ID: q.id})
	}
}

// endQuestion ends an open question. It is an error when it is over already.
func (a *API) endQuestion(id uuid.UUID, state string) error {
	return a.closeQuestion(id, func(question) (uuid.UUID, string, error) { return uuid.Nil, state, nil })
}

// closeQuestion has the first who comes end a question as do says, and takes
// it from the members' screens. With an empty state it stays open.
func (a *API) closeQuestion(id uuid.UUID, do func(question) (guest uuid.UUID, state string, err error)) error {
	first, err := a.waiting.answer(id, do)
	if !first {
		return errNoQuestion
	}
	a.waiting.tellEnd(id, a.sendQuestion)
	return err
}

// forgetQuestions ends the questions whose time is up or whose page is gone,
// and frees the places of guests who were let in and never came.
func (a *API) forgetQuestions(ctx context.Context) {
	for _, q := range a.waiting.takeOverdue() {
		before := q.told
		q.told = nil
		a.sendQuestion(q, before)
		if q.guest != uuid.Nil && !q.started {
			if err := a.neverCame(ctx, q.guest); err != nil {
				a.EndSoon(wire.GuestLeft, q.guest)
			}
		}
	}
}

// look answers the page of somebody who waits: who they are once they were let
// in, first the first time, or else how it stands. Everything the question hangs on is asked again
// each time, so a closed link or a pause ends it within one turn.
func (a *API) look(ctx context.Context, key waitKey) (guest uuid.UUID, first bool, state string, err error) {
	q, ok := a.waiting.poll(key)
	if !ok {
		return uuid.Nil, false, waitNoAnswer, nil
	}
	if q.state != waitOpen {
		return q.guest, !q.started, q.state, nil
	}
	snap, err := a.Perms.Snapshot(ctx)
	if err != nil {
		return uuid.Nil, false, "", err
	}
	f, err := a.find(ctx, a.DB, snap, findByID, q.link.ID)
	if err != nil {
		return uuid.Nil, false, "", err
	}
	if state := a.overFor(snap, f, &q); state != "" {
		if err := a.endQuestion(q.id, state); err != nil {
			return uuid.Nil, false, waitOpen, nil // somebody answers right now: the next turn tells how
		}
		return uuid.Nil, false, state, nil
	}
	return uuid.Nil, false, waitOpen, a.tellMembers(ctx, &q)
}

// overFor says why waiting has no sense any more, "" while it has. An empty
// Talk is no reason: that would tell who is inside. Whoever still has a visit
// gives it up when they come in, so for them full is judged only then.
func (a *API) overFor(snap *perm.Snapshot, f *found, q *question) string {
	if f == nil {
		return waitClosed
	}
	if how, _ := a.state(snap, f); how == doorFull && q.entry.before == uuid.Nil {
		return waitFull
	}
	return ""
}

// answer carries out what a member says to a question. The first answer
// counts. A yes that finds no room or a closed link ends the question too.
func (a *API) answer(ctx context.Context, sub perm.Subject, id uuid.UUID, allow bool) error {
	q, ok := a.waiting.open(id)
	if !ok {
		return errNoQuestion
	}
	snap, err := a.Perms.Snapshot(ctx)
	if err != nil {
		return err
	}
	if !a.mayAnswer(snap, sub.ID, &q.link) {
		return errNoQuestion
	}
	if !allow {
		return a.closeQuestion(id, func(q question) (uuid.UUID, string, error) {
			a.waiting.refuse(q)
			return uuid.Nil, waitNoAnswer, nil
		})
	}
	return a.closeQuestion(id, func(q question) (guest uuid.UUID, state string, err error) {
		if guest, err = a.letIn(ctx, sub, q); err != nil {
			return uuid.Nil, stateAfter(err), err
		}
		return guest, waitLetIn, nil
	})
}

// stateAfter is what a yes that did not work means to the one who waits; ""
// when it can be said again.
func stateAfter(err error) string {
	api, ok := httpx.AsAPIError(err)
	switch {
	case !ok, errors.Is(err, errNoQuestion):
		return ""
	case errors.Is(err, errFull), api.Status == 429:
		return waitFull
	case errors.Is(err, errEmptyTalk):
		return waitNoAnswer
	}
	return waitClosed
}

// letIn stores the guest on sub's word. Everything is asked again under the
// locks of an entry, and what sub may too.
func (a *API) letIn(ctx context.Context, sub perm.Subject, q question) (uuid.UUID, error) {
	var id uuid.UUID
	var ended []uuid.UUID
	err := pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) error {
		f, snap, err := a.lockDoor(ctx, tx, q.entry.ticket)
		if err != nil {
			return err
		}
		if !a.mayAnswer(snap, sub.ID, &f.Link) {
			return errNoQuestion
		}
		// The permissions know this only of members with links of their own.
		if err := lockRow(ctx, tx, errNoQuestion, `SELECT 1 FROM users WHERE id = $1 AND NOT is_guest AND NOT `+auth.InactiveSQL(""), sub.ID); err != nil {
			return err
		}
		id, ended, err = a.store(ctx, tx, snap, f, q.entry)
		return err
	})
	if id != uuid.Nil {
		a.Perms.Invalidate()
	}
	a.sendAway(wire.GuestOver, ended)
	if err != nil && id != uuid.Nil {
		a.EndSoon(wire.GuestOver, id) // the answer to the commit may be what got lost: nobody would use the place
	}
	return id, err
}

// neverCame ends the visit of somebody who was let in and whose page never
// asked again. Nobody was there, so no line says that somebody came: the visit
// loses its link.
func (a *API) neverCame(ctx context.Context, id uuid.UUID) error {
	if err := a.endVisit(ctx, id); err != nil {
		return err
	}
	if _, err := a.DB.Exec(ctx, `UPDATE guests SET link_id = NULL WHERE user_id = $1`, id); err != nil {
		return fmt.Errorf("forget a visit: %w", err)
	}
	return nil
}

// begin starts the visit of somebody who was let in: from here they are
// inside, and see what is written. A page that lost the first answer asks a
// second time, and only gets the same visit again.
func (a *API) begin(ctx context.Context, id uuid.UUID, first bool) (*Visitor, error) {
	if !first {
		return a.visit(ctx, id, 0)
	}
	if _, err := a.DB.Exec(ctx, `UPDATE guests SET entered_at = clock_timestamp(), last_seen_at = NOW() WHERE user_id = $1 AND ended_at IS NULL`, id); err != nil {
		return nil, fmt.Errorf("start a visit: %w", err)
	}
	a.Perms.Invalidate()
	v, err := a.visit(ctx, id, 0)
	if err == nil {
		a.announceArrival(ctx, v.Visit.Link.Channel, id)
	}
	return v, err
}
