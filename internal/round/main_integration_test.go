//go:build integration

package round

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/channels"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/push"
	"github.com/mnema-xyz/talk/v4/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

type fixture struct {
	t     *testing.T
	p     *db.Pool
	asker *auth.User
	text  uuid.UUID
	talk  uuid.UUID
	seen  *events.Recorder
	phone *phone
}

// phone notes the pushes instead of sending them.
type phone struct {
	mu   sync.Mutex
	sent []pushed
}

type pushed struct {
	to    uuid.UUID
	round push.Round
}

func (p *phone) SendRound(_ context.Context, user uuid.UUID, r push.Round) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sent = append(p.sent, pushed{user, r})
	return nil
}

func (p *phone) take() []pushed {
	p.mu.Lock()
	defer p.mu.Unlock()
	sent := p.sent
	p.sent = nil
	return sent
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	p := testutil.DB(t)
	testutil.Reset(t, p)
	f := &fixture{t: t, p: p, seen: &events.Recorder{}, phone: &phone{}}
	f.asker = f.member("asker")
	f.text = f.channel("games", core.ChannelTypeText)
	f.talk = f.channel("lounge", core.ChannelTypeVoice)
	return f
}

// service is a fresh one, as after a restart.
func (f *fixture) service() *Service {
	return NewService(&Service{DB: f.p, Perms: perm.NewService(f.p), Events: f.seen, Push: f.phone})
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.p.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) count(sql string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.p.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func (f *fixture) member(name string) *auth.User {
	f.t.Helper()
	u := &auth.User{ID: uuid.New(), Username: name, DisplayName: name, Role: auth.RoleUser}
	f.exec(`INSERT INTO users (id, username, display_name, password_hash) VALUES ($1, $2, $2, 'test-only-unused')`, u.ID, name)
	return u
}

func (f *fixture) members(n int) []*auth.User {
	f.t.Helper()
	out := make([]*auth.User, n)
	for i := range out {
		out[i] = f.member("member" + uuid.NewString()[:8])
	}
	return out
}

func (f *fixture) channel(name string, kind core.ChannelType) uuid.UUID {
	f.t.Helper()
	c, err := channels.CreateChannelWithStage(context.Background(), f.p, nil, name, kind, "", 0, false)
	if err != nil {
		f.t.Fatal(err)
	}
	return c.ID
}

func input(needed int) Input {
	return Input{Text: "Among Us?", Start: time.Now().Add(time.Hour), Needed: needed}
}

func (f *fixture) ask(user *auth.User, channel uuid.UUID, needed int) uuid.UUID {
	f.t.Helper()
	msg, err := f.service().Create(context.Background(), user, channel, input(needed))
	if err != nil {
		f.t.Fatal(err)
	}
	return msg.ID
}

func (f *fixture) say(user *auth.User, message uuid.UUID, in bool) Tally {
	f.t.Helper()
	s := f.service()
	tally, err := s.Answer(context.Background(), user, f.text, message, in)
	if err != nil {
		f.t.Fatal(err)
	}
	s.Wait()
	return tally
}

// together runs n calls at the same moment and returns their errors.
func together(n int, call func(i int) error) []error {
	errs := make([]error, n)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			errs[i] = call(i)
		}()
	}
	close(start)
	wg.Wait()
	return errs
}
