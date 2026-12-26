package guestchat

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/events/wire"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/perm/permtest"
)

// listeners are the connected guests of one channel.
type listeners struct {
	ch uuid.UUID
	at []uuid.UUID

	mu    sync.Mutex
	sent  []events.Event
	again int
}

func (l *listeners) GuestsAt(ch uuid.UUID) []uuid.UUID {
	if ch != l.ch {
		return nil
	}
	return l.at
}

func (l *listeners) SendToUsers(_ []uuid.UUID, ev events.Event) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sent = append(l.sent, ev)
}

func (l *listeners) ReconnectGuests(uuid.UUID) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.again++
}

func (l *listeners) told() (sent, again int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.sent), l.again
}

func TestTheGuestsReadAgainWhenAMessageCannotBeToldThem(t *testing.T) {
	chat := uuid.New()
	live := &listeners{ch: chat, at: []uuid.UUID{perm.NewGuestID()}}
	a := New(API{Perms: permtest.Unloadable(), Live: live})
	for range feedQueue {
		a.Observe(chat, wire.MessageDelete{ChannelID: chat})
	}
	a.Observe(uuid.New(), &core.MessageCreate{}) // no guests there: nothing to do
	a.Observe(chat, wire.Pong{})                 // no message
	if _, again := live.told(); again != 0 {
		t.Fatal("the guests are sent to read again although there was room")
	}
	a.Observe(chat, &core.MessageCreate{})
	if _, again := live.told(); again != 1 {
		t.Errorf("a full queue: %d times", again)
	}
	ctx, cancel := context.WithCancel(context.Background())
	var done sync.WaitGroup
	done.Go(func() { a.Run(ctx) })
	for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
		if _, again := live.told(); again == 1+feedQueue {
			break
		}
	}
	cancel()
	done.Wait()
	if sent, again := live.told(); sent != 0 || again != 1+feedQueue {
		t.Errorf("without permissions: %d sent, %d times to read again", sent, again)
	}
}

func TestADeleteIsToldOnlyToWhoSawTheMessage(t *testing.T) {
	f := permtest.NewFixture()
	host := uuid.New()
	chat := f.Channel(uuid.Nil)
	max, link := f.GuestIn(perm.GuestChat, chat, host)
	live := &listeners{ch: chat, at: []uuid.UUID{max, perm.NewGuestID()}} // the second one's visit is over
	a := New(API{Perms: f.Service(), Live: live})
	parent := uuid.New()
	for name, tc := range map[string]struct {
		ev   wire.MessageDelete
		want int
	}{
		"written while there": {wire.MessageDelete{ChannelID: link.Channel, CreatedAt: time.Now().Add(time.Second)}, 1},
		"written before":      {wire.MessageDelete{ChannelID: link.Channel, CreatedAt: time.Now().Add(-time.Hour)}, 0},
		"in a thread":         {wire.MessageDelete{ChannelID: link.Channel, CreatedAt: time.Now().Add(time.Second), ParentID: &parent}, 0},
		"no time":             {wire.MessageDelete{ChannelID: link.Channel}, 0},
	} {
		live.sent = nil
		if err := a.tell(context.Background(), published{chat, tc.ev}); err != nil {
			t.Fatal(err)
		}
		if len(live.sent) != tc.want {
			t.Errorf("%s: told %v", name, live.sent)
		}
	}
}
