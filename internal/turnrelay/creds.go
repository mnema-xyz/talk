package turnrelay

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

// authority mints and checks TURN credentials in the TURN REST style
// (draft-uberti-behave-turn-rest): the username is "<expiry unix>:<member
// id>", or "<expiry unix>:<member id>:<token version>:<session id>" for
// credentials bound to a sign-in session (see Session), and the password the
// HMAC of the username under a key derived from the server's session secret.
// The key is the same after a restart: an open tab keeps its credentials for up
// to an hour, and a call that needs the relay must come back after an update.
// It is deliberately not WEBRTC_TURN_SECRET, which belongs to an external coturn.
type authority struct{ secret []byte }

// newAuthority derives the signing key, so the session secret itself is never
// used directly as an HMAC key for a second purpose.
func newAuthority(sessionSecret string) (*authority, error) {
	if sessionSecret == "" {
		return nil, errors.New("turn: no session secret to derive the credential key from")
	}
	m := hmac.New(sha256.New, []byte(sessionSecret))
	m.Write([]byte("mnema-turn-relay-key-v1"))
	return &authority{secret: m.Sum(nil)}, nil
}

func (a *authority) password(username string) string {
	mac := hmac.New(sha256.New, a.secret)
	mac.Write([]byte(username))
	return base64.RawStdEncoding.EncodeToString(mac.Sum(nil))
}

// mint returns the credentials of one member, valid until now+ttl.
func (a *authority) mint(user uuid.UUID, now time.Time, ttl time.Duration) (username, password string, expires time.Time) {
	expires = now.Add(ttl).Truncate(time.Second)
	username = strconv.FormatInt(expires.Unix(), 10) + ":" + user.String()
	return username, a.password(username), expires
}

// mintForSession returns credentials bound to one sign-in session: valid
// until now+ttl or the session's own expiry, whichever comes first, and only
// while the session is alive (see SessionCheck).
func (a *authority) mintForSession(user uuid.UUID, sess Session, now time.Time, ttl time.Duration) (username, password string, expires time.Time) {
	expires = now.Add(ttl)
	if !sess.Expires.IsZero() && sess.Expires.Before(expires) {
		expires = sess.Expires
	}
	expires = expires.Truncate(time.Second)
	username = strconv.FormatInt(expires.Unix(), 10) + ":" + user.String() + ":" +
		strconv.Itoa(sess.TokenVersion) + ":" + sess.ID
	return username, a.password(username), expires
}

var (
	errMalformed = errors.New("malformed username")
	errExpired   = errors.New("credential expired")
)

// credential is a parsed username: the member, the expiry and, for bound
// credentials, the session.
type credential struct {
	user    uuid.UUID
	expires time.Time
	session *Session
}

// parseUsername splits "<expiry>:<member id>" or
// "<expiry>:<member id>:<token version>:<session id>".
func parseUsername(username string) (credential, error) {
	parts := strings.Split(username, ":")
	if len(parts) != 2 && len(parts) != 4 {
		return credential{}, errMalformed
	}
	secs, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || secs <= 0 {
		return credential{}, errMalformed
	}
	user, err := uuid.Parse(parts[1])
	if err != nil || len(parts[1]) != 36 {
		return credential{}, errMalformed
	}
	c := credential{user: user, expires: time.Unix(secs, 0)}
	if len(parts) == 4 {
		sess, ok := parseSession(parts[2], parts[3])
		if !ok {
			return credential{}, errMalformed
		}
		c.session = sess
	}
	return c, nil
}

// parseSession reads the token version and the session id (a UUID, or empty
// for sessions issued before session ids existed) in their canonical form.
func parseSession(version, id string) (*Session, bool) {
	tv, err := strconv.Atoi(version)
	if err != nil || tv < 0 || strconv.Itoa(tv) != version {
		return nil, false
	}
	if id != "" {
		u, err := uuid.Parse(id)
		if err != nil || u.String() != id {
			return nil, false
		}
	}
	return &Session{ID: id, TokenVersion: tv}, true
}

// check validates a username: well formed and not expired. The password is not
// compared here: the TURN exchange proves knowledge of it through the message
// integrity of the request, which is verified against the key derived from it.
func (a *authority) check(username string, now time.Time) (credential, error) {
	c, err := parseUsername(username)
	if err != nil {
		return credential{}, err
	}
	if !c.expires.After(now) {
		return credential{}, errExpired
	}
	return c, nil
}
