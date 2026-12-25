package sfu

import (
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pion/webrtc/v4"
)

// lostAnnouncements is a room with a member whose page could not be reached for
// a while: it was told, or should have been, which layers of its share and its
// camera are wanted, what it gets of somebody's share, and whose cameras not.
type lostAnnouncements struct {
	member, other uuid.UUID
	room          *Room
	peer          *Peer
	told          chan any
}

type (
	wantedNow  struct{ source Source }
	qualityNow QualityState
	cappedNow  []uuid.UUID
)

func newLostAnnouncements(t *testing.T) *lostAnnouncements {
	t.Helper()
	s, err := NewSFU(0, 0, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	l := &lostAnnouncements{member: uuid.New(), other: uuid.New(), told: make(chan any, 16)}
	s.SetLayersWantedHandler(func(_, to uuid.UUID, _ []int) { l.tell(to, wantedNow{SourceScreen}) })
	s.SetCameraLayersWantedHandler(func(_, to uuid.UUID, _ []int) { l.tell(to, wantedNow{SourceCamera}) })
	s.SetScreenQualityHandler(func(_, to, _ uuid.UUID, st QualityState) { l.tell(to, qualityNow(st)) })
	s.SetCamerasCappedHandler(func(_, to uuid.UUID, whose []uuid.UUID) { l.tell(to, cappedNow(whose)) })
	offered := make(chan struct{}, 8)
	l.room, l.peer, err = s.Join(uuid.New(), l.member, "", func(webrtc.SessionDescription) { offered <- struct{}{} }, nil)
	if err != nil {
		t.Fatal(err)
	}
	<-offered // it is not answered, so no other round of signalling follows
	return l
}

func (l *lostAnnouncements) tell(to uuid.UUID, what any) {
	if to == l.member {
		l.told <- what
	}
}

// group is a share or camera with layers.
func (l *lostAnnouncements) group(publisher uuid.UUID, source Source) *layerGroup {
	g := newLayerGroup(string(source), l.room.ID, publisher, l.room.notifier, webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000})
	g.source = source
	l.room.mu.Lock()
	defer l.room.mu.Unlock()
	l.room.groupsLocked(source)[publisher] = g
	return g
}

func (l *lostAnnouncements) next(t *testing.T) any {
	t.Helper()
	select {
	case what := <-l.told:
		return what
	case <-time.After(5 * time.Second):
		t.Fatal("the page is not told")
		return nil
	}
}

func TestAPageThatIsBackIsToldAgainWhatIsOnlyAnnouncedWhenItChanges(t *testing.T) {
	for name, tc := range map[string]struct {
		lost func(*testing.T, *lostAnnouncements)
		want any
	}{
		"which layers of its share are wanted": {func(_ *testing.T, l *lostAnnouncements) {
			l.group(l.member, SourceScreen).refreshWanted()
		}, wantedNow{SourceScreen}},
		"which layers of its camera are wanted": {func(_ *testing.T, l *lostAnnouncements) {
			l.group(l.member, SourceCamera).refreshWanted()
		}, wantedNow{SourceCamera}},
		"which layer of a share it gets": {func(t *testing.T, l *lostAnnouncements) {
			vt, err := l.group(l.other, SourceScreen).newViewer(l.member, 1, 0, "track", "stream")
			if err != nil {
				t.Fatal(err)
			}
			l.peer.putViewerTrack("track", vt)
			vt.report(false)
		}, qualityNow{Layer: -1}},
	} {
		t.Run(name, func(t *testing.T) {
			l := newLostAnnouncements(t)
			tc.lost(t, l)
			if got := l.next(t); got != tc.want {
				t.Fatalf("lost was %v, want %v", got, tc.want)
			}

			l.peer.Reattached()

			for got := l.next(t); got != tc.want; got = l.next(t) {
				if _, ok := got.(cappedNow); !ok { // it is always told whose cameras it does not get
					t.Fatalf("the page was told %v, want %v", got, tc.want)
				}
			}
		})
	}
}

// Also when it is nobody any more: that change may be the one that was lost.
func TestAPageThatIsBackIsToldWhoseCamerasItDoesNotGet(t *testing.T) {
	for _, capped := range [][]uuid.UUID{{uuid.New()}, nil} {
		l := newLostAnnouncements(t)
		l.peer.signalingMu.Lock()
		l.peer.lastCapped = capped
		l.peer.signalingMu.Unlock()

		l.peer.Reattached()

		if got := l.next(t); !reflect.DeepEqual(got, cappedNow(capped)) {
			t.Errorf("the page was told %v, want %v", got, capped)
		}
	}
}

// What a share that has stopped wants is announced when it starts again, and
// not before.
func TestAStoppedShareAnnouncesNothingWhenItsPageIsBack(t *testing.T) {
	l := newLostAnnouncements(t)
	g := l.group(l.member, SourceScreen)
	g.refreshWanted()
	l.next(t)
	g.shareStopped()

	l.peer.Reattached()
	if got := l.next(t); !reflect.DeepEqual(got, cappedNow(nil)) {
		t.Fatalf("the page was told %v", got)
	}

	g.refreshWanted()
	if got := l.next(t); got != (wantedNow{SourceScreen}) {
		t.Errorf("the new start was announced as %v", got)
	}
}
