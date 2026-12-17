// Package secretbox seals small secrets the server must be able to read back
// (outgoing-webhook signing secrets, the VAPID private key) before they are
// stored, so a database dump or backup alone does not expose them.
//
// New data is sealed under DATA_KEY only. Without DATA_KEY nothing is sealed
// and values are stored as they are, with a startup warning: a key derived
// from JWT_SECRET would make a JWT_SECRET rotation destroy these secrets.
// DATA_KEY_PREVIOUS still reads what an earlier DATA_KEY sealed.
//
// A stored value that does not start with Prefix is stored unsealed. Open
// returns it as it is; it is reported as stale when a DATA_KEY is configured,
// so the caller can seal it.
package secretbox

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
)

// Prefix starts every sealed value. Neither a whsec_ secret nor a base64url
// key contains a colon, so it cannot be mistaken for an unsealed value.
const Prefix = "mtks1:"

// ErrUnreadable means the value is sealed and no configured key opens it.
var ErrUnreadable = errors.New("sealed secret cannot be decrypted with any configured key")

// Box holds the keys of an installation. The zero value (and nil) seals
// nothing: Seal returns its input.
type Box struct {
	DataKey         string
	DataKeyPrevious string
}

// Sealing reports whether new values are sealed, that is whether DATA_KEY is set.
func (b *Box) Sealing() bool { return b != nil && b.DataKey != "" }

// root is one DATA_KEY the keys are derived from; id is written in front of
// every value sealed under it.
type root struct {
	secret string
	id     uint32
}

func dataKeyID(secret string) uint32 {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte("mnema-data-key-id-v1"))
	if id := binary.BigEndian.Uint32(m.Sum(nil)); id != 0 {
		return id
	}
	return 1
}

// readRoots are the roots a stored value may be under, the sealing root first.
func (b *Box) readRoots() []root {
	if b == nil {
		return nil
	}
	var out []root
	for _, k := range []string{b.DataKey, b.DataKeyPrevious} {
		if k == "" {
			continue
		}
		r := root{k, dataKeyID(k)}
		if len(out) == 0 || out[0] != r {
			out = append(out, r)
		}
	}
	return out
}

// aead derives the key for purpose, so a root never keys two purposes.
func (r root) aead(purpose string) (cipher.AEAD, error) {
	m := hmac.New(sha256.New, []byte(r.secret))
	m.Write([]byte("mnema-at-rest-" + purpose + "-v1"))
	block, err := aes.NewCipher(m.Sum(nil))
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// aad binds a value to its purpose and owner, so a sealed value copied to
// another row or table does not open.
func aad(id uint32, purpose, owner string) []byte {
	return binary.BigEndian.AppendUint32([]byte(purpose+"\x00"+owner+"\x00"), id)
}

// Seal encrypts plain with AES-256-GCM under DATA_KEY. purpose names what is
// sealed ("outgoing-webhook") and owner which row ("<webhook id>"). Without
// DATA_KEY it returns plain unchanged.
func (b *Box) Seal(purpose, owner, plain string) (string, error) {
	if !b.Sealing() {
		return plain, nil
	}
	r := root{b.DataKey, dataKeyID(b.DataKey)}
	a, err := r.aead(purpose)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, a.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", fmt.Errorf("random nonce: %w", err)
	}
	out := binary.BigEndian.AppendUint32(nil, r.id)
	out = append(out, nonce...)
	out = a.Seal(out, nonce, []byte(plain), aad(r.id, purpose, owner))
	return Prefix + base64.RawURLEncoding.EncodeToString(out), nil
}

// Open returns the secret stored as stored. stale is true when Seal would now
// store something else: the value is unsealed and DATA_KEY is set, or it is
// sealed and DATA_KEY is unset or not the key it is under. The caller should
// store Seal's output instead.
func (b *Box) Open(purpose, owner, stored string) (plain string, stale bool, err error) {
	enc, sealed := strings.CutPrefix(stored, Prefix)
	if !sealed {
		return stored, b.Sealing(), nil
	}
	blob, err := base64.RawURLEncoding.DecodeString(enc)
	if err != nil || len(blob) < 4 {
		return "", false, ErrUnreadable
	}
	id, body := binary.BigEndian.Uint32(blob), blob[4:]
	for i, r := range b.readRoots() {
		if r.id != id {
			continue
		}
		a, err := r.aead(purpose)
		if err != nil || len(body) < a.NonceSize() {
			continue
		}
		if p, err := a.Open(nil, body[:a.NonceSize()], body[a.NonceSize():], aad(id, purpose, owner)); err == nil {
			return string(p), i != 0 || !b.Sealing(), nil
		}
	}
	return "", false, ErrUnreadable
}
