package push

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// TalkNoticeTTL is how long a Talk waiting push lives on the push relay and
// how long the notice worker retries when the send queue is busy.
const TalkNoticeTTL = 10 * time.Minute

// TalkNoticePerson is one waiting member shown in a TalkNotice push.
type TalkNoticePerson struct {
	DisplayName string
	Username    string
}

// TalkNotice is one "somebody is waiting in a Talk" push for one member.
type TalkNotice struct {
	User        uuid.UUID
	ChannelID   uuid.UUID
	ChannelName string
	ChannelSlug string
	// Names are the pre-filtered waiting members, in join order.
	Names []TalkNoticePerson
	At    time.Time
	// TTL overrides TalkNoticeTTL when positive (remaining lifetime on retries).
	TTL time.Duration
}

// TryTalkNotice builds a Talk notice push for n.User and queues it only through
// addIfRoom so it never pushes out another push. It verifies the user has live
// subscriptions and queue room before calling accept (which re-checks rights
// and claims told_at/started_at), so a signed-out account or a busy queue never
// burns a member's cap. It returns retry=true when the queue had no room yet.
func (s *Service) TryTalkNotice(ctx context.Context, n TalkNotice, accept func() (bool, error)) (queued, retry bool, err error) {
	if s == nil || s.Sender == nil || len(n.Names) == 0 {
		return false, false, nil
	}
	s.init()
	locale, preview, devs, ok, err := s.talkNoticeTargets(ctx, n.User)
	if err != nil || !ok {
		return false, false, err
	}
	if !s.jobs.hasRoomFor(n.User, len(devs)) {
		return false, true, nil
	}
	if accept != nil {
		if ok, err := accept(); err != nil || !ok {
			return false, false, err
		}
	}
	body, err := buildTalkNotice(n, locale, preview && s.Previews, s.communityName(ctx)).encode(n.User)
	if err != nil {
		return false, false, fmt.Errorf("encode payload: %w", err)
	}
	return s.enqueueTalkNotice(devs, body, n.ChannelID, n.TTL), false, nil
}

func (s *Service) talkNoticeTargets(ctx context.Context, user uuid.UUID) (locale string, preview bool, devs []target, ok bool, err error) {
	locale, preview, err = loadPushPrefs(ctx, s.DB, user)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil, false, nil // disabled or erased account
	}
	if err != nil {
		return "", false, nil, false, fmt.Errorf("load preferences: %w", err)
	}
	targets, err := targetsFor(ctx, s.DB, []uuid.UUID{user})
	if err != nil {
		return "", false, nil, false, fmt.Errorf("load subscriptions: %w", err)
	}
	devs = targets[user]
	return locale, preview, devs, len(devs) > 0, nil
}

func (s *Service) communityName(ctx context.Context) string {
	if s.Names != nil {
		return s.Names.Get(ctx)
	}
	return "Mnema Talk"
}

func (s *Service) enqueueTalkNotice(devs []target, body []byte, channel uuid.UUID, ttl time.Duration) bool {
	if ttl <= 0 {
		ttl = TalkNoticeTTL
	}
	opts := Options{TTL: ttl, Urgent: false, Topic: talkNoticeTopic(channel), Timeout: sendTimeout}
	queued := false
	for _, t := range devs {
		if s.jobs.addIfRoom(job{target: t, payload: body, opts: opts}) {
			queued = true
		}
	}
	return queued
}

func talkNoticeTopic(channel uuid.UUID) string {
	sum := sha256.Sum256([]byte("talk-notice:" + channel.String()))
	return base64.RawURLEncoding.EncodeToString(sum[:16])
}

// buildTalkNotice composes a type "message" push with a channel and no message
// id, so existing service workers keep it quiet while the app is on screen.
func buildTalkNotice(n TalkNotice, locale string, preview bool, communityName string) Payload {
	p := Payload{
		Version:   1,
		Type:      typeMessage,
		Tag:       "talk-notice:" + n.ChannelID.String(),
		ChannelID: &n.ChannelID,
		Timestamp: n.At.UnixMilli(),
	}
	if !preview {
		p.Title = clean(communityName, maxNameRunes)
		p.Body = text(locale, "talk_notice_no_preview")
		return p
	}
	p.Title = clean(n.ChannelName, maxNameRunes)
	p.ChannelSlug = n.ChannelSlug
	names := make([]string, 0, min(len(n.Names), 2))
	for i := 0; i < len(n.Names) && len(names) < 2; i++ {
		names = append(names, quoteSafeName(n.Names[i].DisplayName, n.Names[i].Username))
	}
	switch len(n.Names) {
	case 1:
		p.Body = fmt.Sprintf(text(locale, "talk_notice_one"), names[0])
	case 2:
		p.Body = fmt.Sprintf(text(locale, "talk_notice_two"), names[0], names[1])
	case 3:
		p.Body = fmt.Sprintf(text(locale, "talk_notice_many_one"), names[0], names[1])
	default:
		p.Body = fmt.Sprintf(text(locale, "talk_notice_many"), names[0], names[1], len(n.Names)-2)
	}
	return p
}

// quoteSafeName strips every quotation mark before the locale's quotation marks
// are placed around a member's name, falling back to username if nothing stays.
func quoteSafeName(displayName, username string) string {
	if s := stripQuotes(displayName); s != "" {
		return s
	}
	return stripQuotes(username)
}

func stripQuotes(s string) string {
	return clean(unquoted(s), maxNameRunes)
}

// unquoted is s without quotation marks, at its own length.
func unquoted(s string) string {
	return strings.Map(func(r rune) rune {
		if isQuotationMark(r) {
			return -1
		}
		return r
	}, s)
}

func isQuotationMark(r rune) bool {
	if unicode.Is(unicode.Pi, r) || unicode.Is(unicode.Pf, r) {
		return true
	}
	switch r {
	case '"', '\'', '`', '\u00b4', '\u02b9', '\u02ba', '\u02bb', '\u02bc', '\u02bd', '\u02ee',
		'\u201a', '\u201e', '\u2032', '\u2033', '\u2034', '\u2035', '\u2036', '\u2037',
		'\u300c', '\u300d', '\u300e', '\u300f', '\u301d', '\u301e', '\u301f',
		'\uff02', '\uff07', '\uff62', '\uff63':
		return true
	}
	return false
}
