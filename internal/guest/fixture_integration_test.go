//go:build integration

package guest

import (
	"context"
	"errors"
	"os"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
	"golang.org/x/crypto/bcrypt"
)

func TestMain(m *testing.M) {
	auth.SetPasswordCostForTests(bcrypt.MinCost)
	os.Exit(testutil.Main(m))
}

// gone records whose connections were closed.
type gone struct {
	mu  sync.Mutex
	ids map[uuid.UUID]int
}

func (g *gone) DisconnectUser(id uuid.UUID) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.ids[id]++
}

// waitFor returns how often the connections of id were closed, once they were:
// that is a moment after the notice.
func (g *gone) waitFor(id uuid.UUID) int {
	for range 500 {
		g.mu.Lock()
		n := g.ids[id]
		g.mu.Unlock()
		if n > 0 {
			return n
		}
		time.Sleep(10 * time.Millisecond)
	}
	return 0
}

func (g *gone) count() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.ids)
}

// rooms says who is in a Talk.
type rooms struct {
	mu sync.Mutex
	in map[uuid.UUID][]uuid.UUID
	// out says who was taken out, and why.
	out map[uuid.UUID]string
	// closed are the guests whose connections alone were closed.
	closed []uuid.UUID
	// notice, if set, runs when a guest is told that the visit is over.
	notice func(id uuid.UUID)
}

func (r *rooms) VoiceMembers(ch uuid.UUID) []uuid.UUID {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.in[ch])
}

func (r *rooms) GuestSeat(uuid.UUID, uuid.UUID) (time.Time, bool) { return time.Time{}, false }

func (r *rooms) CloseGuest(id uuid.UUID) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = append(r.closed, id)
}

func (r *rooms) EndGuest(id uuid.UUID, why string) {
	if r.notice != nil {
		r.notice(id)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.out[id] = why
	for ch, in := range r.in {
		r.in[ch] = slices.DeleteFunc(slices.Clone(in), func(o uuid.UUID) bool { return o == id })
	}
}

// screens says who is online and which questions each member has open.
type screens struct {
	mu     sync.Mutex
	online []uuid.UUID
	open   map[uuid.UUID][]wire.GuestRequest
}

func (s *screens) OnlineUserIDs() []uuid.UUID {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.online)
}

func (s *screens) SendToUsers(ids []uuid.UUID, ev events.Event) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, id := range ids {
		switch e := ev.(type) {
		case wire.GuestRequest:
			s.open[id] = append(slices.DeleteFunc(s.open[id], func(o wire.GuestRequest) bool { return o.ID == e.ID }), e)
		case wire.GuestRequestDone:
			s.open[id] = slices.DeleteFunc(s.open[id], func(o wire.GuestRequest) bool { return o.ID == e.ID })
		}
	}
}

func (s *screens) of(sub perm.Subject) []wire.GuestRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.open[sub.ID])
}

type actorKey struct{}

// world is a community with an open Talk, a chat, a forum with a post and one
// member who may share them.
type world struct {
	t                       *testing.T
	p                       *db.Pool
	api                     *API
	gone                    *gone
	events                  *events.Recorder
	rooms                   *rooms
	screens                 *screens
	owner, member           perm.Subject
	talk, chat, forum, post uuid.UUID
}

func newWorld(t *testing.T) *world {
	t.Helper()
	t.Cleanup(perm.OpenGuestsForTests(perm.GuestsOpen{Talk: true, Chat: true, Post: true, Hidden: true}))
	p := testutil.DB(t)
	testutil.Reset(t, p)
	w := &world{t: t, p: p, events: &events.Recorder{}, gone: &gone{ids: map[uuid.UUID]int{}}, rooms: &rooms{in: map[uuid.UUID][]uuid.UUID{}, out: map[uuid.UUID]string{}},
		screens: &screens{open: map[uuid.UUID][]wire.GuestRequest{}}}
	log := &audit.Log{DB: p, Actor: func(ctx context.Context) (uuid.UUID, string, bool) {
		id, ok := ctx.Value(actorKey{}).(uuid.UUID)
		return id, "actor", ok
	}}
	w.api = New(API{DB: p, Perms: perm.NewService(p), Audit: log, Live: w.gone, Events: w.events, Rooms: w.rooms, Members: w.screens, Sessions: &auth.Sessions{DB: p, Secret: "a-secret-for-tests"}})
	w.owner = perm.Subject{ID: w.user("owner", "admin"), Owner: true}
	w.member = perm.Subject{ID: w.user("anna", "user")}
	w.screens.online = []uuid.UUID{w.owner.ID, w.member.ID}
	w.talk, w.chat, w.forum = w.channel("lounge", "voice"), w.channel("general", "text"), w.channel("travel", "forum")
	w.rooms.in[w.talk] = []uuid.UUID{w.member.ID}
	w.post = w.id(`INSERT INTO messages (channel_id, user_id, title, content) VALUES ($1, $2, 'Trip to Rome', 'who comes?') RETURNING id`, w.forum, w.owner.ID)
	return w
}

func as(sub perm.Subject) context.Context {
	return context.WithValue(context.Background(), actorKey{}, sub.ID)
}

func (w *world) exec(sql string, args ...any) {
	w.t.Helper()
	if _, err := w.p.Exec(context.Background(), sql, args...); err != nil {
		w.t.Fatalf("%s: %v", sql, err)
	}
}

func (w *world) id(sql string, args ...any) uuid.UUID {
	w.t.Helper()
	var id uuid.UUID
	if err := w.p.QueryRow(context.Background(), sql, args...).Scan(&id); err != nil {
		w.t.Fatalf("%s: %v", sql, err)
	}
	return id
}

func (w *world) count(sql string, args ...any) int {
	w.t.Helper()
	var n int
	if err := w.p.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		w.t.Fatalf("%s: %v", sql, err)
	}
	return n
}

func (w *world) user(name, role string) uuid.UUID {
	return w.id(`INSERT INTO users (username, display_name, password_hash, role) VALUES ($1, $1, 'x', $2) RETURNING id`, name, role)
}

func (w *world) channel(name, kind string) uuid.UUID {
	defer w.api.Perms.Invalidate()
	return w.id(`INSERT INTO channels (name, type) VALUES ($1, $2) RETURNING id`, name, kind)
}

// everyone sets what @everyone holds.
func (w *world) everyone(p perm.Set) {
	w.exec(`UPDATE roles SET permissions = $1 WHERE is_everyone`, int64(p))
	w.api.Perms.Invalidate()
}

// give puts a new role with p on the member.
func (w *world) give(sub perm.Subject, p perm.Set) {
	role := w.id(`INSERT INTO roles (name, position, permissions) VALUES (left(gen_random_uuid()::text, 20), 5, $1) RETURNING id`, int64(p))
	w.exec(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, sub.ID, role)
	w.api.Perms.Invalidate()
}

func (w *world) hide(ch uuid.UUID) {
	w.exec(`INSERT INTO permission_overwrites (channel_id, role_id, deny) SELECT $1, id, $2 FROM roles WHERE is_everyone`, ch, int64(perm.ViewChannel))
	w.api.Perms.Invalidate()
}

func (w *world) make(sub perm.Subject, req MakeRequest) *Link {
	w.t.Helper()
	l, err := w.api.makeLink(as(sub), sub, req)
	if err != nil {
		w.t.Fatalf("make a link: %v", err)
	}
	return l
}

// comeIn stores a guest who came through the link.
func (w *world) comeIn(link uuid.UUID) uuid.UUID {
	w.t.Helper()
	id := perm.NewGuestID()
	w.exec(`INSERT INTO users (id, username, display_name, password_hash, is_guest) VALUES ($1, 'guest-' || $2, 'Max', '!guest', TRUE)`, id, id.String()[:8])
	w.exec(`INSERT INTO guests (user_id, link_id) VALUES ($1, $2)`, id, link)
	w.api.Perms.Invalidate()
	return id
}

func (w *world) inside(id uuid.UUID) bool {
	w.t.Helper()
	snap, err := w.api.Perms.Snapshot(context.Background())
	if err != nil {
		w.t.Fatal(err)
	}
	_, _, ok := snap.Guest(id)
	return ok
}

func (w *world) links() int { return w.count(`SELECT COUNT(*) FROM guest_links`) }

func status(err error) int {
	if api, ok := httpx.AsAPIError(err); ok {
		return api.Status
	}
	return 0
}

func (w *world) want(what string, err error, code int) {
	w.t.Helper()
	if status(err) != code {
		w.t.Fatalf("%s: got %v, want status %d", what, err, code)
	}
}

// waitForLock returns once a query of the test database waits for a lock.
func (w *world) waitForLock() error {
	for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(2 * time.Millisecond) {
		var n int
		if err := w.p.QueryRow(context.Background(), `SELECT COUNT(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&n); err != nil || n > 0 {
			return err
		}
	}
	return errors.New("nobody waits for a lock")
}
