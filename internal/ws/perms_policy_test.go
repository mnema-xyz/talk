package ws

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/perm/permtest"
	"github.com/mnema-xyz/talk/v4/internal/sfu"
)

// A permission snapshot read before a revocation must not widen the media
// policy again when it is applied after it.
func TestOlderSnapshotDoesNotReopenARevokedSource(t *testing.T) {
	f := permtest.NewFixture()
	svc := perm.NewServiceFrom(func(context.Context, time.Time) (*perm.Snapshot, error) { return f.Snapshot(), nil })
	h := NewHub(nil, nil, nil, nil, svc)
	t.Cleanup(h.Close)
	media, err := sfu.NewSFU(0, 0, []string{"127.0.0.1"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = media.Close() })
	h.SFU = media
	talk := &core.ChannelInfo{ID: f.Channel(uuid.Nil), Type: core.ChannelTypeVoice}
	m := testClient(h, auth.User{ID: uuid.New()})
	h.joinVoice(m, talk)
	peer := m.peer()
	if peer == nil {
		t.Fatal("no media connection after joining")
	}

	older := f.Fork().Snapshot() // an independent copy, read while Speak is still granted
	f.RoleOverwrite(true, talk.ID, f.EveryoneID(), 0, perm.Speak)
	svc.Invalidate()
	h.applyMediaPolicy(m, older)

	if !peer.DeniedSources().Has(sfu.SourceAudio) {
		t.Fatal("an older snapshot reopened the audio source after Speak was revoked")
	}
}
