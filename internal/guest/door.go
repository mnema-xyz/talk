package guest

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// Rules are the community's rules, which a guest accepts at the door for the
// whole visit.
type Rules struct {
	Version int    `json:"version" minimum:"1"`
	Text    string `json:"text"`
}

// Place is where a link leads.
type Place struct {
	Scope perm.GuestKind `json:"scope" swaggertype:"string" enums:"talk,chat,post"`
	// Name is the name of the Talk, the channel or the forum.
	Name string `json:"name"`
	// Title is the title of the post; only with the scope "post".
	Title string `json:"title,omitempty" binding:"optional"`
}

// How it looks behind the door.
const (
	doorOpen  = "open"
	doorFull  = "full"
	doorEmpty = "empty"
)

// CheckAnswer is what a code opens. Everything that is not a link that works
// right now gives the same answer, valid false and nothing else.
type CheckAnswer struct {
	Valid bool `json:"valid"`
	// Ask: somebody has to let each guest in. Until then the answer says
	// neither where the link leads nor who is there.
	Ask   bool   `json:"ask,omitempty" binding:"optional"`
	Place *Place `json:"place,omitempty" binding:"optional"`
	// State: open, full, or empty (nobody is in the Talk yet).
	State string `json:"state,omitempty" binding:"optional" enums:"open,full,empty"`
	// People is how many are in the Talk; only with the scope "talk".
	People *int   `json:"people,omitempty" binding:"optional" minimum:"0"`
	Rules  *Rules `json:"rules,omitempty" binding:"optional"`
	// Ticket opens the door once, within five minutes.
	Ticket string `json:"ticket,omitempty" binding:"optional"`
}

// found is a link with what the door has to know about its place.
type found struct {
	Link
	place     Place
	userLimit int
	// atLink and atPlace count the guests who hold their place: those with a
	// sign within absentAfter. The others give theirs up (makeRoom).
	atLink, atPlace int
	paused          bool
	rules           Rules
}

// findSQL looks for a link by $2, the column named in it. The settings are the
// row that is always there: a wrong code costs the same one query as a right
// one.
const findSQL = `
	SELECT COALESCE(s.guest_pause_until > NOW(), FALSE) OR COALESCE(s.lockdown AND (s.lockdown_until IS NULL OR s.lockdown_until > NOW()), FALSE),
		CASE WHEN s.rules_text <> '' THEN s.rules_version ELSE 0 END, s.rules_text,
		l.id, COALESCE(l.scope, ''), COALESCE(l.channel_id, '00000000-0000-0000-0000-000000000000'), l.post_id,
		COALESCE(l.created_by, '00000000-0000-0000-0000-000000000000'), COALESCE(l.max_guests, 0), COALESCE(l.ask, FALSE), COALESCE(l.hidden, FALSE),
		COALESCE(c.name, ''), COALESCE(p.title, ''), COALESCE(c.user_limit, 0), g.at_link, g.at_place
	FROM instance_settings s
	LEFT JOIN guest_links l ON %s AND l.closed_at IS NULL AND l.expires_at > NOW()
	LEFT JOIN channels c ON c.id = l.channel_id
	LEFT JOIN messages p ON p.id = l.post_id
	CROSS JOIN LATERAL (
		SELECT COUNT(*) FILTER (WHERE o.id = l.id)::int AS at_link, COUNT(*)::int AS at_place
		FROM guests v JOIN guest_links o ON o.id = v.link_id
		WHERE o.channel_id = l.channel_id AND o.post_id IS NOT DISTINCT FROM l.post_id AND v.ended_at IS NULL
			AND GREATEST(v.last_seen_at, NOW() - make_interval(secs => $1)) > NOW() - make_interval(secs => $2)
	) g`

var (
	findByCode = fmt.Sprintf(findSQL, "l.code = $3")
	findByID   = fmt.Sprintf(findSQL, "l.id = $3")
)

// find returns the link, nil when it does not let anybody in: unknown, closed,
// run out, paused, or its maker could not make it right now.
func (a *API) find(ctx context.Context, q db.Querier, snap *perm.Snapshot, sql string, key any) (*found, error) {
	var f found
	var id *uuid.UUID
	err := q.QueryRow(ctx, sql, a.uptime(), absentAfter.Seconds(), key).Scan(&f.paused, &f.rules.Version, &f.rules.Text,
		&id, &f.Scope, &f.ChannelID, &f.PostID, &f.CreatedBy, &f.MaxGuests, &f.Ask, &f.Hidden,
		&f.place.Name, &f.place.Title, &f.userLimit, &f.atLink, &f.atPlace)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("look up a guest link: %w", err)
	}
	f.place.Scope = f.Scope
	if id != nil {
		f.ID = *id
	}
	// Asked for a link that is not there too: the same steps either way.
	if may := snap.MayShare(perm.Subject{ID: f.CreatedBy}, f.forPerm()); id == nil || f.paused || !may {
		return nil, nil
	}
	return &f, nil
}

// uptime is how long this server runs, in seconds. A duration and not a time:
// the database compares it with its own clock.
func (a *API) uptime() float64 { return time.Since(a.started).Seconds() }

// check answers what a code opens.
func (a *API) check(ctx context.Context, code string) (*CheckAnswer, error) {
	if strings.ContainsRune(code, 0) {
		code = "" // the database refuses this sign with an error; no code has it
	}
	snap, err := a.Perms.Snapshot(ctx)
	if err != nil {
		return nil, err
	}
	f, err := a.find(ctx, a.DB, snap, findByCode, code)
	if err != nil || f == nil {
		return &CheckAnswer{}, err
	}
	out := &CheckAnswer{Valid: true, Ask: f.Ask, Ticket: a.tickets.give(f.ID, f.ChannelID)}
	if f.rules.Version > 0 {
		out.Rules = &f.rules
	}
	if f.Ask {
		return out, nil
	}
	out.Place = &f.place
	var people int
	out.State, people = a.state(snap, f)
	if f.Scope == perm.GuestTalk {
		out.People = &people
	}
	return out, nil
}

// state says whether somebody could come in now, and how many are in the Talk.
func (a *API) state(snap *perm.Snapshot, f *found) (string, int) {
	in := a.inTalk(f)
	switch {
	case f.Scope == perm.GuestTalk && !slices.ContainsFunc(in, func(id uuid.UUID) bool { return !isGuest(snap, id) }):
		return doorEmpty, len(in) // guests are never alone in a Talk
	case f.atLink >= f.MaxGuests, f.atPlace >= maxAtPlace, f.userLimit > 0 && len(in) >= f.userLimit:
		return doorFull, len(in)
	}
	return doorOpen, len(in)
}

// inTalk lists who is in the Talk of a link; nobody for a chat or a post.
func (a *API) inTalk(f *found) []uuid.UUID {
	if f.Scope != perm.GuestTalk || a.Rooms == nil {
		return nil
	}
	return a.Rooms.VoiceMembers(f.ChannelID)
}

func isGuest(snap *perm.Snapshot, id uuid.UUID) bool {
	_, _, guest := snap.Guest(id)
	return guest
}
