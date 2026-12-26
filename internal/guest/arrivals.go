package guest

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// In a chat and in a forum post a quiet line says who came as a guest, and over
// whose link. It is no message: it makes nothing unread, sends no push and
// reaches no bot and no search. In a Talk the list of who is there says it.

// lineKept is how long the line of a visit that is over is shown, maxLines how
// many of them at most.
const (
	lineKept = 7 * 24 * time.Hour
	maxLines = 200
)

// ChannelGuest is one visit as the members of a place see it.
type ChannelGuest struct {
	ID            uuid.UUID `json:"id" format:"uuid"`
	Name          string    `json:"name"`
	LinkOwnerID   uuid.UUID `json:"link_owner_id" format:"uuid"`
	LinkOwnerName string    `json:"link_owner_name"`
	// PostID is the forum post the link leads to; omitted in a chat.
	PostID *uuid.UUID `json:"post_id,omitempty" binding:"optional" format:"uuid"`
	// At is when the guest came in.
	At time.Time `json:"at" format:"date-time"`
}

// ChannelGuests are the guests of a chat or a forum, the first one first.
type ChannelGuests struct {
	// Guests are inside now.
	Guests []ChannelGuest `json:"guests"`
	// Left are the visits that ended within the last seven days, 200 at most.
	Left []ChannelGuest `json:"left"`
}

const visitsSQL = `SELECT v.user_id, u.display_name, l.created_by, m.display_name, l.post_id, v.entered_at
	FROM guests v JOIN users u ON u.id = v.user_id AND u.is_guest
	JOIN guest_links l ON l.id = v.link_id AND l.scope <> 'talk' JOIN users m ON m.id = l.created_by AND NOT m.is_guest `

// getChannelGuests handles GET /api/channels/{channelID}/guests.
//
// @Summary List the guests of a chat or a forum
// @Description For members who see the channel: who came in through a guest link, over whose link, and when. `guests` are inside now, `left` are the visits that ended within the last seven days. A forum has the guests of all its posts, each with its `post_id`. Empty for a Talk: there the guests are in the list of who is in it. New ones are told with `guest_arrived`. 404 while guest links are not available.
// @ID listChannelGuests
// @Tags Guests
// @Produce json
// @Security cookieAuth
// @Param channelID path string true "Channel ID." Format(uuid)
// @Success 200 {object} ChannelGuests "The guests, the first one first."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the channel does not exist or is hidden from the caller, or guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/channels/{channelID}/guests [get]
func (a *API) getChannelGuests(w http.ResponseWriter, r *http.Request) error {
	ch, err := httpx.PathUUID(r, "channelID")
	if err != nil {
		return err
	}
	ctx := r.Context()
	if err := a.Perms.RequireChannel(ctx, auth.UserFrom(ctx).Subject(), ch, perm.ViewChannel); err != nil {
		return err
	}
	out, err := a.channelGuests(ctx, ch)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (a *API) channelGuests(ctx context.Context, ch uuid.UUID) (out ChannelGuests, err error) {
	if out.Guests, err = a.readVisits(ctx, visitsSQL+`WHERE l.channel_id = $1 AND v.ended_at IS NULL ORDER BY v.entered_at, v.user_id`, ch); err != nil {
		return ChannelGuests{}, err
	}
	out.Left, err = a.readVisits(ctx, `SELECT * FROM (`+visitsSQL+`WHERE l.channel_id = $1 AND v.ended_at > NOW() - make_interval(secs => $2)
		ORDER BY v.entered_at DESC, v.user_id LIMIT $3) latest ORDER BY entered_at, user_id`, ch, lineKept.Seconds(), maxLines)
	return out, err
}

func (a *API) readVisits(ctx context.Context, sql string, args ...any) ([]ChannelGuest, error) {
	rows, _ := a.DB.Query(ctx, sql, args...)
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[ChannelGuest])
	if err != nil {
		return nil, fmt.Errorf("list the guests of a channel: %w", err)
	}
	return out, nil
}

// announceArrival tells the members of a chat or a forum that a guest came.
func (a *API) announceArrival(ctx context.Context, channel, id uuid.UUID) {
	if a.Events == nil {
		return
	}
	came, err := a.readVisits(ctx, visitsSQL+`WHERE v.user_id = $1 AND v.ended_at IS NULL`, id)
	if err != nil {
		slog.Warn("a guest came in unannounced", "channel", channel, "err", err)
		return
	}
	for _, g := range came { // none in a Talk, or when they are gone already
		a.Events.BroadcastChannel(channel, wire.GuestArrived{ChannelID: channel, PostID: g.PostID, At: g.At,
			User: wire.GuestParty{ID: g.ID, Name: g.Name}, LinkOwner: wire.GuestParty{ID: g.LinkOwnerID, Name: g.LinkOwnerName}})
	}
}
