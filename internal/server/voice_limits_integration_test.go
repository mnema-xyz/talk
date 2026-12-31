//go:build integration

package server

import (
	"bytes"
	"encoding/binary"
	"net/http"
	"testing"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/media"
)

// mp4Lasting is as much of the repack's MP4 as the length is read from.
func mp4Lasting(d time.Duration) []byte {
	const scale = 48000
	box := func(typ string, body []byte) []byte {
		out := binary.BigEndian.AppendUint32(nil, uint32(8+len(body)))
		return append(append(out, typ...), body...)
	}
	mvhd := make([]byte, 20)
	binary.BigEndian.PutUint32(mvhd[12:], scale)
	binary.BigEndian.PutUint32(mvhd[16:], uint32(d*scale/time.Second))
	return box("moov", box("mvhd", mvhd))
}

func TestARecordingAHairOverFiveMinutesIsKept(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice := a.register(admin, "alice")
	length := 305*time.Second + 10*time.Millisecond
	t.Cleanup(media.SetVoiceRepackForTests(func([]byte) ([]byte, error) { return mp4Lasting(length), nil }))
	wantStatus(t, "305.01 s", alice.voice(ch, recording(t)), http.StatusUnsupportedMediaType)
	a.requireNothingStored()

	length = 300*time.Second + 10*time.Millisecond
	res := alice.voice(ch, recording(t))
	wantStatus(t, "300.01 s", res, http.StatusCreated)
	var msg core.Message
	res.decode(t, &msg)
	if ms := msg.Attachments[0].VoiceMS; ms == nil || *ms != 300010 {
		t.Fatalf("length: %s", res.body)
	}
}

func TestTheUploadLimitHoldsForVoiceMessages(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice := a.register(admin, "alice")
	wantStatus(t, "set limit", admin.put("/api/admin/upload-limit", map[string]any{"max_upload_mb": 1}), http.StatusOK)
	wantStatus(t, "over the limit", alice.voice(ch, bytes.Repeat([]byte{1}, 2<<20)), http.StatusRequestEntityTooLarge)
	a.requireNothingStored()
	wantStatus(t, "under the limit", alice.voice(ch, recording(t)), http.StatusCreated)
}

func TestVoiceMessagesCountAgainstTheUploadRate(t *testing.T) {
	a, admin, ch := voiceApp(t, nil)
	alice := a.register(admin, "alice")
	// What is refused as no recording counts too, so that the rate is soon spent.
	for i := range 60 {
		if res := alice.voice(ch, []byte("no recording")); res.status != http.StatusUnsupportedMediaType {
			t.Fatalf("attempt %d: %d %s", i+1, res.status, res.body)
		}
	}
	wantStatus(t, "the 61st voice message of the minute", alice.voice(ch, []byte("no recording")), http.StatusTooManyRequests)
	wantStatus(t, "a file after them", alice.uploadParts("/api/channels/"+ch.String()+"/upload", pngFile(1<<10)), http.StatusTooManyRequests)
}

func TestAVoiceMessageWithoutFileStorageIsUnavailable(t *testing.T) {
	a := newAppWithDeps(t, false, nil, func(d *Deps) { d.Store = nil })
	admin := a.seedAdmin()
	ch := a.createChannel(admin, "general", "text")
	wantStatus(t, "voice message", admin.voice(ch, recording(t)), http.StatusServiceUnavailable)
}
