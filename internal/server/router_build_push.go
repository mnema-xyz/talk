package server

import (
	"errors"
	"log/slog"
	"time"

	"github.com/mnema-xyz/talk/v4/internal/later"
	"github.com/mnema-xyz/talk/v4/internal/push"
	"github.com/mnema-xyz/talk/v4/internal/safego"
	"github.com/mnema-xyz/talk/v4/internal/ssrf"
	"github.com/mnema-xyz/talk/v4/internal/talknotice"
)

// newPush builds Web Push: the key pair, the sender, the handler for the
// devices API and, when push is on, the delivery service that taps the hub's
// events. Requests go only to push services, through the SSRF-guarded client
// that allows public addresses alone.
func (c *components) newPush() error {
	cfg := c.cfg
	var pusher later.Notifier
	h := push.Handler{DB: c.d.DB, Sessions: c.sessions, Enabled: cfg.PushEnabled, PreviewsAllowed: cfg.PushPreviews == "user"}
	if cfg.PushEnabled {
		keys, err := push.LoadKeys(c.ctx, c.d.DB, c.secrets)
		if errors.Is(err, push.ErrKeyUnreadable) {
			// The stored key pair is kept: restoring the key brings push back
			// with every subscription intact.
			slog.Error("push: DISABLED. The stored VAPID private key cannot be opened with the configured DATA_KEY / DATA_KEY_PREVIOUS. Restore the DATA_KEY the server ran with before (or set it as DATA_KEY_PREVIOUS next to the new DATA_KEY) and restart; the stored key pair was not touched", "err", err)
			h.Enabled = false
			c.pushH = push.NewHandler(h)
			c.newLater(nil)
			c.newSystemNotices(nil)
			c.wireTalkNotices(nil)
			return nil
		}
		if err != nil {
			return err
		}
		client := c.d.PushClient
		if client == nil {
			client = ssrf.NewClient(ssrf.NewDialer(&ssrf.Policy{}), 10*time.Second)
		}
		svc := &push.Service{
			DB: c.d.DB, Names: c.d.Names, Perms: c.permSvc, Previews: h.PreviewsAllowed, Burst: c.d.PushBurst,
			Sender: &push.Sender{Keys: keys, Subject: push.Subject(cfg.PushVAPIDSubject, cfg.PublicURL), HTTP: client},
		}
		c.addTap(svc.Observe)
		c.addDMTap(svc.Observe) // conversations reach no webhook or bot, only push to their members
		safego.Go("push_service", safego.Crash, func() { svc.Run(c.ctx) })
		h.Keys, h.Service = keys, svc
		pusher = svc
	}
	c.pushH = push.NewHandler(h)
	c.newLater(pusher)
	c.newSystemNotices(pusher)
	var noticePusher talknotice.Pusher
	if h.Service != nil {
		noticePusher = h.Service
	}
	c.wireTalkNotices(noticePusher)
	return nil
}
