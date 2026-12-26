package guest

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/raid"
	"github.com/mnema-xyz/talk/v4/internal/textcut"
)

var (
	errLinkOver  = httpx.ErrNotFound("this link does not work any more")
	errNewRules  = httpx.ErrConflict("the rules have changed: read them again")
	errFull      = httpx.ErrConflict("it is full right now")
	errEmptyTalk = httpx.ErrConflict("nobody is in the Talk yet")
)

// EnterRequest is the body of POST /api/guest/enter.
type EnterRequest struct {
	// Ticket is the one from the check, good once.
	Ticket string `json:"ticket" maxLength:"64"`
	Name   string `json:"name" minLength:"1" maxLength:"24"`
	// RulesVersion is the version of the rules the guest has accepted; 0 where
	// there are none.
	RulesVersion int `json:"rules_version" binding:"optional" minimum:"0"`
}

// guestName checks the name somebody wants to be called by.
func guestName(raw string) (string, error) {
	name, err := httpx.CleanName("name", raw, auth.MaxDisplayNameLen, true)
	if err != nil {
		return "", err
	}
	if httpx.IsSystemName(name) {
		return "", httpx.ErrSystemName
	}
	if httpx.IsReservedMention(name) {
		return "", httpx.ErrInvalidInput("this name is reserved")
	}
	return name, nil
}

// entry is one attempt to come in.
type entry struct {
	ticket ticket
	name   string
	rules  int
	// address is where the request comes from, as the limits count it.
	address string
	// ip is the address itself, as kept for the Owner; nil: none is kept.
	ip *netip.Addr
	// before is a visit this browser still has: it ends when the new one starts.
	before uuid.UUID
}

// enter lets somebody in. Whatever the check said is asked again under the
// locks, and the numbers are counted there, so many at once get no more than
// one after the other would. A link that asks answers errAsk and the link: the
// checks were passed, and nothing was changed.
func (a *API) enter(ctx context.Context, e entry) (id uuid.UUID, asks *Link, err error) {
	var ended []uuid.UUID
	err = pgx.BeginFunc(ctx, a.DB, func(tx pgx.Tx) error {
		f, snap, err := a.lockDoor(ctx, tx, e.ticket)
		if err != nil {
			return err
		}
		if f.Ask {
			asks = &f.Link
			return a.wouldFit(ctx, tx, snap, f, e)
		}
		id, ended, err = a.store(ctx, tx, snap, f, e)
		return err
	})
	// Also after an error: the answer to the commit may be what got lost.
	if id != uuid.Nil {
		a.Perms.Invalidate() // it has to know the new guest
	}
	a.sendAway(wire.GuestOver, ended)
	if err == nil {
		a.announceArrival(ctx, e.ticket.channel, id)
	}
	return id, asks, err
}

// store makes room for a guest and stores them, or says why not. It returns
// whose visits it ended for that.
func (a *API) store(ctx context.Context, tx pgx.Tx, snap *perm.Snapshot, f *found, e entry) (id uuid.UUID, ended []uuid.UUID, err error) {
	if e.rules != f.rules.Version {
		return uuid.Nil, nil, errNewRules
	}
	if ended, err = a.makeRoom(ctx, tx, snap, f, e); err != nil {
		return uuid.Nil, nil, err
	}
	id, err = a.insertGuest(ctx, tx, f, e)
	return id, ended, err
}

// wouldFit asks what store asks, and answers errAsk when somebody may put the
// question to the members. Either way its error takes back what makeRoom did.
// That nobody is in the Talk is not said: who waits learns nothing about who
// is inside.
func (a *API) wouldFit(ctx context.Context, tx pgx.Tx, snap *perm.Snapshot, f *found, e entry) error {
	if e.rules != f.rules.Version {
		return errNewRules
	}
	if _, err := a.makeRoom(ctx, tx, snap, f, e); err != nil && !errors.Is(err, errEmptyTalk) {
		return err
	}
	return errAsk
}

// lockDoor takes the locks of an entry and reads everything about the link
// again. The order: the channel, the settings, the link. Deleting a channel
// holds the channel and then its links and the settings, on a server restored
// from a backup in this order; whoever does not wait for the channel first and
// holds the settings can then wait for the link for ever.
func (a *API) lockDoor(ctx context.Context, tx pgx.Tx, t ticket) (*found, *perm.Snapshot, error) {
	if err := lockRow(ctx, tx, errLinkOver, `SELECT 1 FROM channels WHERE id = $1 FOR KEY SHARE`, t.channel); err != nil {
		return nil, nil, err
	}
	if err := raid.LockGuestEntry(ctx, tx); err != nil {
		return nil, nil, err
	}
	if err := lockRow(ctx, tx, errLinkOver, `SELECT 1 FROM guest_links WHERE id = $1 FOR UPDATE`, t.link); err != nil {
		return nil, nil, err
	}
	snap, err := a.Perms.SnapshotTx(ctx, tx)
	if err != nil {
		return nil, nil, err
	}
	f, err := a.find(ctx, tx, snap, findByID, t.link)
	if err == nil && f == nil {
		err = errLinkOver
	}
	return f, snap, err
}

// makeRoom ends the visit this browser had before, applies the limits, and
// lets the guest who has been absent longest give up their place when it is
// full. It returns whose visits it ended.
func (a *API) makeRoom(ctx context.Context, tx pgx.Tx, snap *perm.Snapshot, f *found, e entry) ([]uuid.UUID, error) {
	var ended []uuid.UUID
	if e.before != uuid.Nil {
		var err error
		if ended, err = endGuests(ctx, tx, []uuid.UUID{e.before}); err != nil {
			return nil, err
		}
	}
	atLink, atPlace, err := a.checkNumbers(ctx, tx, f, e)
	if err != nil {
		return nil, err
	}
	switch in := a.inTalk(f); {
	case f.Scope != perm.GuestTalk:
	case len(in) == 0 || allGuests(snap, in):
		return nil, errEmptyTalk
	case f.userLimit > 0 && len(in) >= f.userLimit:
		return nil, errFull
	}
	if atLink < f.MaxGuests && atPlace < maxAtPlace {
		return ended, nil
	}
	gone, err := a.absent(ctx, tx, f, atLink >= f.MaxGuests)
	if err != nil {
		return nil, err
	}
	out, err := endGuests(ctx, tx, []uuid.UUID{gone})
	return append(ended, out...), err
}

func allGuests(snap *perm.Snapshot, ids []uuid.UUID) bool {
	for _, id := range ids {
		if !isGuest(snap, id) {
			return false
		}
	}
	return true
}

const guestsHere = `FROM guests v JOIN guest_links o ON o.id = v.link_id
	WHERE o.channel_id = $1 AND o.post_id IS NOT DISTINCT FROM $2`

// checkNumbers refuses an entry over the limits of new guests, and returns how
// many are there now through the link and at the place.
func (a *API) checkNumbers(ctx context.Context, tx pgx.Tx, f *found, e entry) (atLink, atPlace int, err error) {
	var newLink, newPlace, newHere, here int
	err = tx.QueryRow(ctx, `
		SELECT COUNT(*) FILTER (WHERE v.ended_at IS NULL AND v.link_id = $3), COUNT(*) FILTER (WHERE v.ended_at IS NULL),
			COUNT(*) FILTER (WHERE v.link_id = $3 AND v.entered_at > NOW() - make_interval(secs => $4)),
			COUNT(*) FILTER (WHERE v.entered_at > NOW() - make_interval(secs => $4)),
			COUNT(*) FILTER (WHERE v.link_id = $3 AND v.net_tag = $5 AND v.entered_at > NOW() - INTERVAL '1 hour'),
			COUNT(*) FILTER (WHERE v.link_id = $3 AND v.net_tag = $5 AND v.ended_at IS NULL)
		`+guestsHere, f.ChannelID, f.PostID, f.ID, newWindow.Seconds(), a.netTag(e.address, f.ID)).
		Scan(&atLink, &atPlace, &newLink, &newPlace, &newHere, &here)
	switch {
	case err != nil:
		err = fmt.Errorf("count guests: %w", err)
	case newHere >= newPerAddress:
		err = tooMany(time.Hour)
	case here >= maxPerAddress:
		err = httpx.ErrConflict(fmt.Sprintf("%d guests from this network are here already", maxPerAddress))
	case newLink >= newPerLink, newPlace >= newPerPlace:
		err = tooMany(newWindow)
	}
	return atLink, atPlace, err
}

func tooMany(retry time.Duration) error {
	e := httpx.NewAPIError(http.StatusTooManyRequests, httpx.CodeRateLimited, "too many guests came in lately: try again later")
	e.RetryAfter = retry
	return e
}

// absent finds the guest longest without a sign, at least absentAfter: of the
// link when the link is full, else of the place. Nobody is absent from before
// the server started.
func (a *API) absent(ctx context.Context, tx pgx.Tx, f *found, ofLink bool) (uuid.UUID, error) {
	var id uuid.UUID
	err := tx.QueryRow(ctx, `SELECT v.user_id `+guestsHere+` AND v.ended_at IS NULL AND (NOT $3 OR v.link_id = $4)
			AND GREATEST(v.last_seen_at, NOW() - make_interval(secs => $5)) <= NOW() - make_interval(secs => $6)
		ORDER BY v.last_seen_at, v.user_id LIMIT 1`,
		f.ChannelID, f.PostID, ofLink, f.ID, a.uptime(), absentAfter.Seconds()).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, errFull
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("find an absent guest: %w", err)
	}
	return id, nil
}

// keptAddress is the address of the guest who comes in, as it is stored for the
// Owner: nil when the operator keeps none or it is no address.
func (a *API) keptAddress(r *http.Request) *netip.Addr {
	addr, err := netip.ParseAddr(strings.Trim(httpx.ClientIP(r), "[]"))
	if err != nil || a.AddressDays == 0 {
		return nil
	}
	addr = addr.Unmap().WithZone("")
	return &addr
}

// netTag stands for an address in the limits of one link. It is keyed and
// holds the link, so it neither gives the address back nor tells that two
// guests of different links came from the same one.
func (a *API) netTag(address string, link uuid.UUID) []byte {
	mac := hmac.New(sha256.New, []byte(a.Sessions.Secret))
	mac.Write([]byte("guest-net\x00" + link.String() + "\x00" + address))
	return mac.Sum(nil)[:16]
}

// insertGuest stores the guest under a name nobody at the place has.
func (a *API) insertGuest(ctx context.Context, tx pgx.Tx, f *found, e entry) (uuid.UUID, error) {
	taken, err := a.namesHere(ctx, tx, f)
	if err != nil {
		return uuid.Nil, err
	}
	id := perm.NewGuestID()
	var tail [6]byte
	mustRandom(tail[:])
	if _, err := tx.Exec(ctx, `INSERT INTO users (id, username, display_name, password_hash, is_guest, rules_accepted_version)
		VALUES ($1, $2, $3, '!guest', TRUE, $4)`, id, "guest-"+hex.EncodeToString(tail[:]), freeName(e.name, taken), e.rules); err != nil {
		return uuid.Nil, fmt.Errorf("store guest: %w", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO guests (user_id, link_id, net_tag, address) VALUES ($1, $2, $3, $4)`, id, f.ID, a.netTag(e.address, f.ID), e.ip); err != nil {
		return uuid.Nil, fmt.Errorf("store visit: %w", err)
	}
	return id, nil
}

// namesHere are the names a new guest will see at the place, as they look to a
// reader: of the guests there, of who is in the Talk, of who wrote in the
// post. No others: a number behind the name must not tell that somebody the
// guest does not see has an account.
func (a *API) namesHere(ctx context.Context, tx pgx.Tx, f *found) (map[string]bool, error) {
	rows, _ := tx.Query(ctx, `
		SELECT u.display_name FROM guests v JOIN guest_links o ON o.id = v.link_id JOIN users u ON u.id = v.user_id AND u.is_guest
			WHERE o.channel_id = $1 AND o.post_id IS NOT DISTINCT FROM $2 AND v.ended_at IS NULL
		UNION SELECT display_name FROM users WHERE id = ANY($3)
		UNION SELECT u.display_name FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = $2 OR m.parent_id = $2`,
		f.ChannelID, f.PostID, a.inTalk(f))
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("read the names at a place: %w", err)
	}
	out := make(map[string]bool, len(names))
	for _, n := range names {
		out[httpx.NameSkeleton(n)] = true
	}
	return out, nil
}

// freeName puts a number behind a name that is taken.
func freeName(name string, taken map[string]bool) string {
	out := name
	for n := 2; taken[httpx.NameSkeleton(out)]; n++ {
		number := fmt.Sprintf(" %d", n)
		out = textcut.Runes(name, auth.MaxDisplayNameLen-len(number)) + number
	}
	return out
}
