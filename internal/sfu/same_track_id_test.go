package sfu

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/safego"
)

// A member comes back on a new connection with the track ID it had, while an
// offer to a viewer is still on its way. The viewer must get the new track, and
// not keep the one of the connection that is gone.
func TestAMemberWhoComesBackWithTheSameTrackIDIsHeardByABusyViewer(t *testing.T) {
	s := newTestSFU(t)
	room := uuid.New()
	speaker, viewer := newClient(t), newClient(t)
	speaker.publishAudio("mic")
	speaker.join(s, room)
	viewer.join(s, room)
	before := waitTrack(t, viewer)

	viewer.peer.signalingMu.Lock()
	again := newClient(t)
	again.id = speaker.id
	again.publishAudio("mic")
	again.join(s, room)
	waitPublished(t, s.Room(room), again.peer)
	viewer.peer.finishSignalingTask()

	if after := waitTrack(t, viewer); after.SSRC() == before.SSRC() {
		t.Errorf("the viewer still gets track %d of the connection that is gone", before.SSRC())
	}
}

func waitPublished(t *testing.T, r *Room, publisher *Peer) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		published := false
		safego.Locked(r.mu.RLocker(), func() {
			for _, info := range r.trackLocals {
				published = published || info.publisher == publisher
			}
		})
		if published {
			return
		}
	}
	t.Fatal("the new connection's track was not published")
}
