//go:build integration

package push

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestTryTalkNoticeDeliversAndSkipsSignedOutAccount(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	ctx := context.Background()
	alice := e.member("alice")
	bob := e.member("bob")

	// Register bob's push under a session jti and revoke that session (signed out).
	e.exec(`DELETE FROM push_subscriptions WHERE user_id = $1`, bob.id)
	if _, err := upsert(ctx, e.pool, bob.id, newSubscription{
		endpoint: e.push.URL + "/device/bob-out", p256dh: bob.browser.p256dh(), auth: bob.browser.secret(),
		label: "Signed out browser", sessionID: "jti-signed-out",
	}); err != nil {
		t.Fatal(err)
	}
	e.exec(`INSERT INTO revoked_sessions (jti, expires_at) VALUES ('jti-signed-out', NOW() + INTERVAL '1 hour')`)

	// Signed-out account: accept is never called and zero pushes go out.
	accepted := false
	queued, retry, err := e.svc.TryTalkNotice(ctx, TalkNotice{
		User: bob.id, ChannelID: e.general, ChannelName: "Lounge",
		Names: []TalkNoticePerson{{DisplayName: "Anna", Username: "anna"}}, At: time.Now(),
	}, func() (bool, error) {
		accepted = true
		return true, nil
	})
	if err != nil || queued || retry || accepted {
		t.Fatalf("signed-out account: queued=%v retry=%v accepted=%v err=%v", queued, retry, accepted, err)
	}

	// Live account: accept runs and encrypted push arrives with type=message, no message_id, TTL=10m.
	queued, retry, err = e.svc.TryTalkNotice(ctx, TalkNotice{
		User: alice.id, ChannelID: e.general, ChannelName: "Lounge", ChannelSlug: "lounge",
		Names: []TalkNoticePerson{{DisplayName: `Anna"`, Username: "anna"}}, At: time.Now(),
	}, func() (bool, error) { return true, nil })
	if err != nil || !queued || retry {
		t.Fatalf("live account: queued=%v retry=%v err=%v", queued, retry, err)
	}
	raw := e.pushedTo("/device/alice", 1)[0]
	if ttl := raw.header.Get("TTL"); ttl != "600" {
		t.Fatalf("TTL = %q, want 600", ttl)
	}
	got := e.content(alice, raw)
	if got.Type != typeMessage || got.ChannelID == nil || *got.ChannelID != e.general || got.MessageID != nil || got.Title != "Lounge" || got.Body != "“Anna” is in the Talk." {
		t.Fatalf("payload: %+v", got)
	}
}

func TestTryTalkNoticeRefusesFullQueueWithoutDroppingMessagePushes(t *testing.T) {
	e := newEnv(t, http.StatusCreated)
	ctx := context.Background()
	alice := e.member("alice")

	// Fill the queue to half capacity (maxQueued/2 = 2048) with ordinary message pushes.
	// Hold a separate sendQueue directly via an unstarted Service so jobs stay queued.
	svc := &Service{
		DB: e.pool, Perms: e.perms.Service(), Previews: true,
		Sender: &Sender{Keys: testKeys(t), Subject: "mailto:ops@example.com", HTTP: e.push.Client()},
	}
	svc.init()
	for i := range maxQueued / 2 {
		dev := uuid.New()
		if !svc.jobs.add(job{target: target{id: dev, userID: uuid.New()}, payload: []byte("msg"), opts: Options{Topic: uuid.NewString()}}) {
			t.Fatalf("failed to seed queue at %d", i)
		}
	}
	before := svc.jobs.size

	accepted := false
	queued, retry, err := svc.TryTalkNotice(ctx, TalkNotice{
		User: alice.id, ChannelID: e.general, ChannelName: "Lounge",
		Names: []TalkNoticePerson{{DisplayName: "Anna", Username: "anna"}}, At: time.Now(),
	}, func() (bool, error) {
		accepted = true
		return true, nil
	})
	if err != nil || queued || !retry || accepted {
		t.Fatalf("full queue: queued=%v retry=%v accepted=%v err=%v", queued, retry, accepted, err)
	}
	if svc.jobs.size != before {
		t.Fatalf("queue size changed from %d to %d: a message push was dropped or added", before, svc.jobs.size)
	}
}
