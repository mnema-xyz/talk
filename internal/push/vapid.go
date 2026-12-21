// Package push delivers Web Push notifications (RFC 8030) for new messages.
//
// Payloads are encrypted for the receiving browser (RFC 8291) and the request
// is signed with the server's VAPID key (RFC 8292), so a push service sees
// neither the sender, the channel nor the text. The encryption and signing are
// done by github.com/SherClockHolmes/webpush-go (MIT, pinned in go.mod); this
// package owns everything around it: who is notified, the key pair, the
// subscriptions, and refusing to be used as a request proxy.
package push

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"

	webpush "github.com/SherClockHolmes/webpush-go"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v3/internal/db"
	"github.com/mnema-xyz/talk/v3/internal/secretbox"
)

// Keys is the server's VAPID key pair in base64url (unpadded). The private key
// never leaves the server: it is not logged and no endpoint returns it.
type Keys struct {
	Public  string
	Private string
}

const (
	publicKeyLen  = 65 // uncompressed P-256 point
	privateKeyLen = 32
)

// valid reports whether both halves decode to the sizes a P-256 key has.
func (k Keys) valid() bool {
	pub, errPub := base64.RawURLEncoding.DecodeString(k.Public)
	priv, errPriv := base64.RawURLEncoding.DecodeString(k.Private)
	return errPub == nil && errPriv == nil && len(pub) == publicKeyLen && len(priv) == privateKeyLen
}

// ErrKeyUnreadable is the stored VAPID private key being sealed under a key
// that is not configured. The stored pair is left as it is.
var ErrKeyUnreadable = errors.New("push: the stored VAPID private key cannot be read with the configured DATA_KEY / DATA_KEY_PREVIOUS")

// LoadKeys returns the stored key pair and creates it on first use. Several
// servers starting at once agree on whichever row was written first. A stored
// pair that does not decode is an error, never silently replaced: replacing it
// would end every subscription without anyone noticing.
//
// The private key is stored sealed (see internal/secretbox). A pair stored
// unsealed by an earlier release is read as it is and sealed on this load, as
// is one sealed under a key that is no longer the sealing key. Without DATA_KEY
// the key is stored as it is. A sealed key that no configured key opens is
// never deleted or replaced: the row stays and LoadKeys returns
// ErrKeyUnreadable, so the caller can run with push off until DATA_KEY /
// DATA_KEY_PREVIOUS are restored (a new pair would end every push subscription
// for good). A stored pair that is unsealed but malformed stays an error.
func LoadKeys(ctx context.Context, q db.Querier, box *secretbox.Box) (Keys, error) {
	keys, stored, err := readKeys(ctx, q, box)
	if errors.Is(err, secretbox.ErrUnreadable) {
		return Keys{}, ErrKeyUnreadable
	}
	if errors.Is(err, pgx.ErrNoRows) {
		if keys, err = createKeys(ctx, q, box); err != nil {
			return Keys{}, err
		}
	} else if err != nil {
		return Keys{}, fmt.Errorf("read vapid keys: %w", err)
	} else if keys.valid() && stored != "" {
		// stored is set when the row is not under the sealing key.
		sealed, err := box.Seal(secretPurpose, secretOwner, keys.Private)
		if err != nil {
			return Keys{}, fmt.Errorf("seal vapid key: %w", err)
		}
		if _, err := q.Exec(ctx, `UPDATE push_vapid SET private_key = $1 WHERE private_key = $2`, sealed, stored); err != nil {
			return Keys{}, fmt.Errorf("seal vapid key: %w", err)
		}
	}
	if !keys.valid() {
		return Keys{}, errors.New("stored vapid keys are malformed")
	}
	return keys, nil
}

const (
	secretPurpose = "vapid-private-key"
	secretOwner   = "push_vapid"
)

// readKeys returns the pair with the private key in the clear. stored is the
// value in the row when it has to be sealed again, else empty.
func readKeys(ctx context.Context, q db.Querier, box *secretbox.Box) (k Keys, stored string, err error) {
	if err = q.QueryRow(ctx, `SELECT public_key, private_key FROM push_vapid`).Scan(&k.Public, &stored); err != nil {
		return Keys{}, "", err
	}
	plain, stale, err := box.Open(secretPurpose, secretOwner, stored)
	if err != nil {
		return Keys{}, "", err
	}
	k.Private = plain
	if !stale {
		stored = ""
	}
	return k, stored, nil
}

func createKeys(ctx context.Context, q db.Querier, box *secretbox.Box) (Keys, error) {
	private, public, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		return Keys{}, fmt.Errorf("generate vapid keys: %w", err)
	}
	sealed, err := box.Seal(secretPurpose, secretOwner, private)
	if err != nil {
		return Keys{}, fmt.Errorf("seal vapid key: %w", err)
	}
	if _, err := q.Exec(ctx, `
		INSERT INTO push_vapid (public_key, private_key) VALUES ($1, $2)
		ON CONFLICT (singleton) DO NOTHING`, public, sealed); err != nil {
		return Keys{}, fmt.Errorf("store vapid keys: %w", err)
	}
	keys, _, err := readKeys(ctx, q, box)
	if err != nil {
		return Keys{}, fmt.Errorf("read vapid keys: %w", err)
	}
	return keys, nil
}

// fallbackSubject is used when PUBLIC_URL is not https (development): push
// services want a contact, and the real services accept any mailto address.
const fallbackSubject = "mailto:push@mnema.invalid"

// Subject picks the VAPID contact: the configured one, else PUBLIC_URL when it
// is https, else a placeholder address.
func Subject(configured, publicURL string) string {
	switch {
	case configured != "":
		return configured
	case strings.HasPrefix(publicURL, "https://"):
		return publicURL
	}
	return fallbackSubject
}

// subscriber is the form the library wants: an https URL as is, an e-mail
// address without its mailto: scheme (the library adds it).
func subscriber(subject string) string {
	return strings.TrimPrefix(subject, "mailto:")
}
