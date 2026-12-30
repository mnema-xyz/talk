package server

import (
	"context"
	"github.com/mnema-xyz/talk/v4/internal/chat/expiry"
	"github.com/mnema-xyz/talk/v4/internal/chat/readstate"
	"github.com/mnema-xyz/talk/v4/internal/voicetext"
	"log/slog"
	"net"
	"net/url"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/audit"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/auth/account"
	"github.com/mnema-xyz/talk/v4/internal/auth/authn"
	"github.com/mnema-xyz/talk/v4/internal/auth/memberadmin"
	"github.com/mnema-xyz/talk/v4/internal/automod"
	"github.com/mnema-xyz/talk/v4/internal/bot"
	"github.com/mnema-xyz/talk/v4/internal/chat"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/chat/messages"
	"github.com/mnema-xyz/talk/v4/internal/communityevents"
	"github.com/mnema-xyz/talk/v4/internal/config"
	"github.com/mnema-xyz/talk/v4/internal/discordimport"
	"github.com/mnema-xyz/talk/v4/internal/emoji"
	"github.com/mnema-xyz/talk/v4/internal/events"
	"github.com/mnema-xyz/talk/v4/internal/gateway"
	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/guestchat"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/later"
	"github.com/mnema-xyz/talk/v4/internal/linkpreview"
	"github.com/mnema-xyz/talk/v4/internal/mailer"
	"github.com/mnema-xyz/talk/v4/internal/media"
	"github.com/mnema-xyz/talk/v4/internal/memlimit"
	"github.com/mnema-xyz/talk/v4/internal/moderation"
	"github.com/mnema-xyz/talk/v4/internal/onboarding"
	"github.com/mnema-xyz/talk/v4/internal/opwarn"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/poll"
	"github.com/mnema-xyz/talk/v4/internal/push"
	"github.com/mnema-xyz/talk/v4/internal/roles"
	"github.com/mnema-xyz/talk/v4/internal/round"
	"github.com/mnema-xyz/talk/v4/internal/safego"
	"github.com/mnema-xyz/talk/v4/internal/secretbox"
	"github.com/mnema-xyz/talk/v4/internal/slash"
	"github.com/mnema-xyz/talk/v4/internal/slashcmd"
	"github.com/mnema-xyz/talk/v4/internal/ssrf"
	"github.com/mnema-xyz/talk/v4/internal/sysnotice"
	"github.com/mnema-xyz/talk/v4/internal/talknotice"
	"github.com/mnema-xyz/talk/v4/internal/update"
	"github.com/mnema-xyz/talk/v4/internal/webhook"
	"github.com/mnema-xyz/talk/v4/internal/wiki"
	"github.com/mnema-xyz/talk/v4/internal/ws"
)

// The hub ties each WebSocket to its session through this; without it a
// sign-out of one session would not end that session's sockets.
var _ ws.SessionClaimer = (*auth.Sessions)(nil)

const (
	// apiWritesPerMinute is a member's budget for requests that change
	// something (and for anything else that is not a read).
	apiWritesPerMinute = 600
	// apiReadsPerMinute is the separate budget for GET, HEAD and OPTIONS: opening
	// and closing posts, scrolling and switching channels fetch many pages a
	// second, and none of it may be refused. 50 a second still stops a runaway
	// script.
	apiReadsPerMinute = 3000
)

// components are the handlers and background workers NewRouter assembles
// before it mounts their routes. The new* methods fill it in stages; a later
// stage may depend on what an earlier one set.
type components struct {
	d       Deps
	cfg     *config.Config
	ctx     context.Context // bounds the background workers
	trusted []*net.IPNet

	sessions *auth.Sessions
	hub      *ws.Hub
	permSvc  *perm.Service
	pub      events.Publisher
	auditLog *audit.Log
	authH    *authn.Handler
	members  *memberadmin.API
	account  *account.API
	chatH    *chat.Handler
	rolesH   *roles.Handler
	guests   *guest.API
	guestsIn *guestchat.API
	importH  *discordimport.Handler
	onboardH *onboarding.Handler
	noticeH  *sysnotice.Handler
	mediaH   *media.Handler
	// voiceText is nil while the feature is off.
	voiceText *voicetext.Service
	emojiH    *emoji.Handler
	modH      *moderation.Handler
	engine    *automod.Engine

	outgoing *webhook.Dispatcher
	recount  *readstate.Recounter
	webhookH *webhook.Handler
	// secrets seals the secrets the server must read back (outgoing webhooks, VAPID).
	secrets *secretbox.Box

	pushH           *push.Handler
	talkNotices     *talknotice.Watcher
	later           *later.Service
	expiry          *expiry.Sweeper
	eventsH         *communityevents.Handler
	wikiH           *wiki.Handler
	eventsScheduler *communityevents.Scheduler

	botH     *bot.Handler
	botAuthn *bot.Authenticator
	cmds     *bot.Commands
	pollSvc  *poll.Service
	rounds   *round.Service
	gw       *gateway.Gateway

	mail    *mailer.Mailer // nil: SMTP not configured
	systemH *systemHandler
	opsSrc  *opsSource

	previewH *linkpreview.Handler

	wsPerIP, perUser, readsPerUser, previewsPerUser, uploadsPerUser *httpx.RateLimiter
}

// newCore builds the session, hub, permission and audit services and the
// chat, role and media handlers on top of them.
func (c *components) newCore() {
	d, cfg := c.d, c.cfg
	c.sessions = &auth.Sessions{
		DB:              d.DB,
		Secret:          cfg.JWTSecret,
		PreviousSecret:  cfg.JWTSecretPrevious,
		DataKey:         cfg.DataKey,
		DataKeyPrevious: cfg.DataKeyPrevious,
		TTL:             time.Duration(cfg.SessionExpiryHours) * time.Hour,
		Secure:          cfg.SecureCookies(),
	}
	c.secrets = &secretbox.Box{DataKey: cfg.DataKey, DataKeyPrevious: cfg.DataKeyPrevious}
	if !c.secrets.Sealing() {
		slog.Warn("DATA_KEY is not set: outgoing webhook signing secrets and the push (VAPID) private key are stored unencrypted. Set DATA_KEY (openssl rand -hex 32) to seal them")
	}
	c.permSvc = d.Perms
	if c.permSvc == nil {
		c.permSvc = perm.NewService(d.DB)
	}
	c.permSvc.SetUploadCeiling(cfg.MaxUploadMB)
	hub := ws.NewHub(d.DB, c.sessions, d.SFU, cfg.AllowedOrigins, c.permSvc)
	hub.UpgradeLimit = httpx.NewRateLimiter(30, time.Minute).Named("ws_user")
	c.wsPerIP = httpx.NewRateLimiter(120, time.Minute).Named("ws_ip")
	hub.Version = d.Version
	hub.UpgradeSeen = func(upgraded bool) { d.Setup.RecordWebSocket(upgraded, time.Now()) }
	c.hub = hub
	c.wireTURN(d.TURN)
	c.pub = hub
	if d.Events != nil {
		c.pub = d.Events
	}

	c.auditLog = &audit.Log{DB: d.DB, Actor: auditActor, Viewer: auditViewer(c.permSvc)}
	safego.Go("audit_retention", safego.Crash, func() { c.auditLog.RunRetention(c.ctx, cfg.AuditRetentionDays, 6*time.Hour) })

	c.newAuth(hub)
	if d.Store != nil {
		c.authH.Objects = d.Store
		c.authH.ObjectMissing = media.IsMissingObject
		safego.Go("export_sweep", safego.Crash, func() { c.account.RunExportSweep(c.ctx, 0) })
	}
	safego.Go("slow_mode_prune", safego.Crash, func() { messages.RunSlowModePrune(c.ctx, d.DB, time.Hour) })
	c.newChat()
	c.rolesH = roles.New(roles.Handler{Perms: c.permSvc, Events: c.pub, Audit: c.auditLog, SelfRoleLimit: httpx.NewRateLimiter(6, time.Minute).Named("self_roles")})
	c.onboardH = onboarding.NewHandler(d.DB, c.permSvc)
	c.onboardH.Names, c.onboardH.Events = d.Names, c.pub
	c.newImport()
	if d.Store != nil {
		c.onboardH.Store = d.Store
		c.chatH.Objects = d.Store
		c.importH.Importer.Objects = d.Store
	}
	c.emojiH = emoji.New(emoji.Handler{DB: d.DB, Store: d.Store, Events: c.pub, Perms: c.permSvc, Max: cfg.EmojiMax,
		UploadLimit: httpx.NewRateLimiter(emoji.UploadsPer10Minutes, 10*time.Minute).Named("emoji_upload")})
	c.mediaH = media.New(&media.Handler{
		DB:             d.DB,
		Store:          d.Store,
		Bucket:         cfg.S3Bucket,
		Events:         c.pub,
		MaxUploadBytes: int64(cfg.MaxUploadMB) << 20,
		RetentionDays:  cfg.MediaRetentionDays,
		Online:         hub,
		Perms:          c.permSvc,
		InFlight:       media.NewInFlight(memlimit.Container()),
		Quota: media.Quota{
			PerUserBytes: int64(cfg.UploadQuotaMBPerDay) << 20,
			TotalBytes:   int64(cfg.MediaMaxTotalMB) << 20,
			MinFreeBytes: int64(cfg.MediaMinFreeMB) << 20,
			DiskPath:     cfg.MediaDiskPath,
		},
	})
	c.newVoiceText()
	media.StartAvatarReencode(c.ctx, d.DB, d.Store, cfg.S3Bucket, &audit.Log{DB: d.DB}, c.pub)
	c.newGuests()
	c.wirePersonalData()
	c.startGuestCleanUp()
}

// voiceTextOn is the messages.voice_text flag: voice messages are on, the
// program that writes their text is set up, and there is where to read the
// files from.
func voiceTextOn(d Deps) bool {
	return core.VoiceMessagesOn() && d.Config.TranscribeConfigured() && d.Store != nil && d.DB != nil
}

// newVoiceText builds the queue of voice texts and starts its worker, when
// voice messages are on and the program is set up.
func (c *components) newVoiceText() {
	cfg := c.cfg
	if !voiceTextOn(c.d) {
		if cfg.TranscribeToken != "" && !cfg.TranscribeConfigured() {
			slog.Warn("text for voice messages is off: TRANSCRIBE_URL must be an http(s) address and TRANSCRIBE_TOKEN at least 32 characters")
		}
		return
	}
	c.voiceText = voicetext.New(voicetext.Config{
		DB: c.d.DB, Store: c.d.Store, Files: c.mediaH, Events: c.pub, Automod: c.engine,
		URL: cfg.TranscribeURL, Token: cfg.TranscribeToken, Timing: c.d.VoiceText,
	})
	safego.Go("voice_text", safego.Crash, func() { c.voiceText.Run(c.ctx) })
}

// newMail builds the SMTP client when configured and hands it to the account
// flows that need it. Without SMTP_HOST both stay nil and those flows are off.
func (c *components) newMail() error {
	m, err := mailer.New(c.cfg.SMTP)
	if err != nil {
		return err
	}
	c.authH.PublicURL = c.cfg.PublicURL
	if m != nil {
		c.mail = m
		c.authH.Mail = m
	}
	return nil
}

// newWebhooks builds the incoming webhook handler and the outgoing
// dispatcher, which taps the hub's events.
func (c *components) newWebhooks() {
	d := c.d
	// Outgoing webhooks may only reach public addresses (see internal/ssrf).
	ssrfPolicy := &ssrf.Policy{Allow: c.cfg.WebhookAllowPrivateTargets}
	c.outgoing = webhook.NewDispatcher(d.DB, ssrf.NewClient(ssrf.NewDialer(ssrfPolicy), 10*time.Second), d.Version)
	c.outgoing.Box = c.secrets
	// Seal what an earlier release stored as it was; deliveries read both forms meanwhile.
	if d.DB != nil {
		if n, failed, err := webhook.ResealOutgoing(c.ctx, d.DB, c.secrets); err != nil {
			slog.Warn("outgoing webhooks: sealing stored secrets failed", "err", err)
		} else if n > 0 || failed > 0 {
			slog.Info("outgoing webhooks: signing secrets sealed", "sealed", n, "unreadable", failed)
		}
	}
	c.addTap(c.outgoing.Observe)
	core.AttachOutbox(d.DB, c.outgoing)
	c.hub.Presence = auditPresence(c.ctx, c.auditLog, d.DB)
	safego.Go("webhook_dispatch", safego.Crash, func() { c.outgoing.Run(c.ctx) })
	c.webhookH = webhook.New(webhook.Handler{DB: d.DB, Events: c.pub, Media: c.mediaH, Perms: c.permSvc, Online: c.hub, PublicURL: c.cfg.PublicURL, Outgoing: c.outgoing, Policy: ssrfPolicy, Box: c.secrets})
}

// newBots builds the bot API, its commands and the gateway, and wires the
// gateway into the hub and the permission service.
func (c *components) newBots() {
	d, hub := c.d, c.hub
	c.botH = bot.NewHandler(bot.Handler{DB: d.DB, Perms: c.permSvc, Media: c.mediaH, Events: c.pub, Audit: c.auditLog})
	c.botAuthn = bot.NewAuthenticator(d.DB, c.permSvc)
	c.pollSvc = poll.NewService(poll.Service{DB: d.DB, Perms: c.permSvc, Events: c.pub, Online: hub, Audit: c.auditLog})
	c.cmds = bot.NewCommands(bot.Commands{DB: d.DB, Perms: c.permSvc, Events: c.pub, Online: hub, Builtins: builtinCommands(c.pollSvc, slashcmd.Services{DB: d.DB, Perms: c.permSvc, Events: c.pub, Posts: c.chatH.Posts(), Members: c.members, Chat: c.chatH, Audit: c.auditLog})})
	gw := gateway.New(gateway.Config{Auth: c.botAuthn, Perms: c.permSvc, DB: d.DB, PublicURL: c.cfg.PublicURL})
	c.gw = gw
	c.botH.OnRevoke = c.cmds.ForgettingOnRevoke(gw.Revoke)
	gw.OnPresence = hub.SetBotPresence
	gw.OnStatus = func(id uuid.UUID, status string, a *gateway.Activity) {
		var act *ws.BotActivity
		if a != nil {
			act = &ws.BotActivity{Type: a.Type, Name: a.Name}
		}
		hub.SetBotStatus(id, status, act)
	}
	c.authH.OnAccountEnded = func(id uuid.UUID) {
		gw.RevokeUser(id)
		c.guests.AccountEnded(id)
	}
	c.authH.OnRemoved = c.guests.Removed
	c.cmds.Deliver = gw
	c.cmds.AllowSend = c.botAuthn.AllowSend
	c.cmds.Messages = c.chatH.BotMessages()
	safego.Go("bot_gateway", safego.Crash, func() { gw.Run(c.ctx) })
	// Both the hub and the gateway learn about permission changes, and the
	// gateway sees every event the hub publishes (as outgoing webhooks do).
	c.permSvc.SetNotifier(notifiers{hub, gw, eventsNotifier{c}})
	c.addTap(gw.Observe)
}

// addTap chains f after the taps already on the hub, so no component replaces
// another's tap.
func (c *components) addTap(f func(ch uuid.UUID, ev events.Event)) {
	prev := c.hub.Tap
	c.hub.Tap = func(ch uuid.UUID, ev events.Event) {
		if prev != nil {
			prev(ch, ev)
		}
		f(ch, ev)
	}
}

// newSystem builds the admin System tab's handler, its ops sampler and, when
// configured, the self-update client.
func (c *components) newSystem() error {
	d, cfg := c.d, c.cfg
	h := &systemHandler{
		cfg:      cfg,
		db:       d.DB,
		hub:      c.hub,
		sfu:      d.SFU,
		turn:     d.TURN,
		storage:  d.StorageReady,
		hasStore: d.Store != nil,
		version:  d.Version,
		names:    d.Names,
		started:  time.Now(),
		updates:  d.Updates,
		mail:     c.mail,

		testMailLimit: httpx.NewRateLimiter(5, 10*time.Minute).Named("test_mail"),
		probeLimit:    httpx.NewRateLimiter(12, 10*time.Minute).Named("connection_probe"),
		wsReportLimit: httpx.NewRateLimiter(30, 10*time.Minute).Named("ws_report"),
		speed:         newSpeedTest(),
	}
	if h.version == "" {
		h.version = "dev"
	}
	h.events = c.pub
	h.speed.callRunning = func() bool { return c.hub != nil && c.hub.Stats().VoiceParticipants > 0 }
	h.warnings = opwarn.Default
	h.setup = d.Setup
	c.opsSrc = &opsSource{db: d.DB, hub: c.hub, sfu: d.SFU, storage: d.StorageReady, hasStore: d.Store != nil, version: h.version}
	h.ops = newOpsSampler(c.opsSrc)
	safego.Go("ops_view", safego.Crash, func() { h.ops.run(c.ctx) })
	h.self = selfUpdate{confirm: c.authH.ConfirmPassword, now: time.Now}
	if cfg.SelfUpdateConfigured() {
		u, err := update.NewUpdater(cfg.UpdaterURL, cfg.UpdaterToken)
		if err != nil {
			return err
		}
		h.self.updater = u
	}
	c.systemH = h
	return nil
}

// newLinkPreviews builds the link card handler when previews are enabled.
func (c *components) newLinkPreviews() {
	if !c.cfg.LinkPreviews {
		return
	}
	fetcher := linkpreview.New()
	// Our own public address leads back into the LAN through the
	// router (hairpin NAT); never let a preview fetch go there.
	if u, err := url.Parse(c.cfg.PublicURL); err == nil {
		hosts := append([]string{u.Hostname()}, c.cfg.WebRTCAnnounce...)
		deny := func() {
			dctx, dcancel := context.WithTimeout(c.ctx, denyTimeout)
			defer dcancel()
			fetcher.Deny(dctx, hosts...)
		}
		deny()
		// A home connection's public IP changes; keep the list current.
		safego.Go("link_preview_deny", safego.Crash, func() { refreshPreviewDeny(c.ctx, denyRefresh, deny) })
	}
	c.previewH = &linkpreview.Handler{Fetcher: fetcher}
}

// builtinCommands is the server's own slash commands, in menu order. Adding a
// command means implementing slash.Builtin and listing it here.
func builtinCommands(polls *poll.Service, svc slashcmd.Services) *slash.Registry {
	reg := slash.NewRegistry()
	for _, b := range append([]slash.Builtin{poll.Command{Service: polls}}, slashcmd.Commands(svc)...) {
		if err := reg.Add(b); err != nil {
			panic(err) // a malformed built-in definition is a programming error
		}
	}
	return reg
}
