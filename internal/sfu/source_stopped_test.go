package sfu

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pion/webrtc/v4"
)

// afterHoldoff waits until late packets of a source stopped just now are no
// longer held back by time alone. The test clients keep sending meanwhile.
func afterHoldoff() { time.Sleep(resumeHoldoff + 300*time.Millisecond) }

func assertStaysStopped(t *testing.T, r *Room, user uuid.UUID, sources ...Source) {
	t.Helper()
	afterHoldoff()
	for _, source := range sources {
		if n := r.sourceCount(user, source); n != 0 {
			t.Errorf("late packets published the stopped %s again (%d tracks)", source, n)
		}
	}
	if st := r.MediaStates()[user]; st != (MediaState{}) {
		t.Errorf("a member who stopped their video is announced with %+v", st)
	}
}

// A packet that arrives long after the camera was switched off brings nothing
// back: whoever joins then (a reloaded page) is not sent a camera that is off.
// Started again, the camera is there at once, also for them.
func TestLatePacketsDoNotBringAStoppedCameraBack(t *testing.T) {
	s := newTestSFU(t)
	room := uuid.New()
	pub := newClient(t)
	pub.publishVideo("screen-line")
	pub.publishVideo("camera")
	pub.join(s, room)
	r := s.Room(room)
	waitSources(t, r, pub.id, SourceCamera, 1)
	waitSources(t, r, pub.id, SourceScreen, 1)
	r.RemoveUserSource(pub.id, SourceScreen)

	r.RemoveUserSource(pub.id, SourceCamera)
	assertStaysStopped(t, r, pub.id, SourceCamera, SourceScreen)
	newcomer := newClient(t)
	newcomer.join(s, room)
	select {
	case tr := <-newcomer.tracks:
		t.Fatalf("a member who joined after the stop was sent %q", tr.StreamID())
	case <-time.After(700 * time.Millisecond):
	}

	r.SourceStarted(pub.id, SourceCamera)
	if got := waitTrack(t, newcomer).StreamID(); got != CameraStreamPrefix+pub.id.String() {
		t.Fatalf("the newcomer was sent %q, want the camera that was started again", got)
	}
	if n := r.sourceCount(pub.id, SourceScreen); n != 0 {
		t.Fatalf("starting the camera published the stopped screen (%d tracks)", n)
	}
}

// A stopped screen share stays away with its layers and comes back with all of
// them.
func TestLatePacketsDoNotBringAStoppedShareBack(t *testing.T) {
	s := newTestSFU(t)
	room := uuid.New()
	pub := newClient(t)
	pub.publishLayers(25)
	pub.join(s, room)
	r := s.Room(room)
	waitSources(t, r, pub.id, SourceScreen, 3)

	r.RemoveUserSource(pub.id, SourceScreen)
	assertStaysStopped(t, r, pub.id, SourceScreen)
	r.SourceStarted(pub.id, SourceScreen)
	waitSources(t, r, pub.id, SourceScreen, 3)
}

// The sound of a share stops and starts with it; the voice is left alone.
func TestLatePacketsDoNotBringTheSoundOfAStoppedShareBack(t *testing.T) {
	s := newTestSFU(t)
	room := uuid.New()
	pub := newClient(t)
	pub.publishAudio("mic")
	pub.publishAudio("screen-audio")
	pub.join(s, room)
	r := s.Room(room)
	waitSources(t, r, pub.id, SourceAudio, 1)
	waitSources(t, r, pub.id, SourceScreenAudio, 1)

	r.RemoveUserSource(pub.id, SourceScreen)
	assertStaysStopped(t, r, pub.id, SourceScreenAudio)
	if n := r.sourceCount(pub.id, SourceAudio); n != 1 {
		t.Fatalf("stopping the share left %d voices, want 1", n)
	}
	r.SourceStarted(pub.id, SourceScreen)
	waitSources(t, r, pub.id, SourceScreenAudio, 1)
}

// A layer whose very first packets arrive after the stop is not published
// either, and is there once the camera is on again.
func TestLayerArrivingAfterTheStopWaitsForTheNextStart(t *testing.T) {
	s := newTestSFU(t)
	room := uuid.New()
	pub := newClient(t)
	_, start := pub.publishCameraLayers(25)
	pub.join(s, room)
	r := s.Room(room)
	if err := r.SetCameraLayers(pub.id, []Layer{{1280, 720, 30}, {640, 360, 30}, {320, 180, 15}}); err != nil {
		t.Fatal(err)
	}
	waitSFUCondition(t, "the first answer", func() bool { return pub.peer.PC.CurrentRemoteDescription() != nil })
	r.RemoveUserSource(pub.id, SourceCamera)
	if err := r.SetCameraLayers(pub.id, []Layer{{1280, 720, 30}, {640, 360, 30}, {320, 180, 15}}); err != nil {
		t.Fatal(err)
	}
	start()
	waitSFUCondition(t, "the layers to arrive", func() bool { return len(r.latestCapture(pub.id, SourceCamera)) == 3 })
	assertStaysStopped(t, r, pub.id, SourceCamera)
	r.SourceStarted(pub.id, SourceCamera)
	waitSources(t, r, pub.id, SourceCamera, 3)
}

// A camera or share switched off and on again before the first answer goes out
// with that answer. The web client up to 3.3.38 sends only the stop then. Later
// stops are kept again.
func TestVideoStoppedBeforeTheFirstAnswerIsPublishedWithIt(t *testing.T) {
	s := newTestSFU(t)
	room := uuid.New()
	pub := newClient(t)
	pub.publishVideo("screen-line")
	pub.publishVideo("camera")
	pub.joinWith(func(offer func(webrtc.SessionDescription)) (*Peer, error) {
		r, p, err := s.Join(room, pub.id, "", offer, nil)
		if err == nil {
			r.RemoveUserSource(pub.id, SourceCamera)
			r.RemoveUserSource(pub.id, SourceScreen)
		}
		return p, err
	})
	r := s.Room(room)
	waitSources(t, r, pub.id, SourceCamera, 1)
	waitSources(t, r, pub.id, SourceScreen, 1)

	r.RemoveUserSource(pub.id, SourceCamera)
	r.RemoveUserSource(pub.id, SourceScreen)
	// Somebody who speaks joins, so the publisher answers another offer: that
	// answer is not the first and starts nothing.
	speaker := newClient(t)
	speaker.publishAudio("mic")
	speaker.join(s, room)
	waitTrack(t, pub)
	assertStaysStopped(t, r, pub.id, SourceCamera, SourceScreen)
}

// A start announced by someone without a connection in the room is ignored.
func TestStartWithoutAPeerIsIgnored(t *testing.T) {
	_, r, pub, _ := joinTwo(t)
	r.SourceStarted(uuid.New(), SourceCamera)
	r.SourceStarted(pub, SourceCamera) // nothing arrived yet
	if len(r.MediaStates()) != 0 {
		t.Fatalf("media states %v", r.MediaStates())
	}
}
