// Package secretbox seals small secrets the server must be able to read back
// (outgoing-webhook signing secrets, the VAPID private key) before they are
// stored, so a database dump or backup alone does not expose them.
//
// It follows the key setup of the sealed authenticator secrets
// (internal/auth/two_factor_keys.go): new data goes under DATA_KEY when it is
// set and under a key derived from JWT_SECRET otherwise, so an installation
// without DATA_KEY works unchanged. DATA_KEY_PREVIOUS and JWT_SECRET_PREVIOUS
// still read what an earlier key sealed.
//
// A stored value that does not start with Prefix is a value written before
// sealing existed. Open returns it as it is and reports it as stale, so it
// stays readable and the caller can seal it again.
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

// Box holds the keys of an installation. The zero value cannot seal.
type Box struct {
	// Secret is JWT_SECRET: the root when DATA_KEY is empty.
	Secret string
	// PreviousSecret is JWT_SECRET_PREVIOUS.
	PreviousSecret  string
	DataKey         string
	DataKeyPrevious string
}

// root is one secret the keys are derived from. id 0 is a session secret
// (the key an installation has without DATA_KEY); a DATA_KEY root has a
// non-zero id written in front of every value sealed under it.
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

func (b *Box) sealingRoot() (root, error) {
	switch {
	case b == nil:
		return root{}, errors.New("secretbox: no keys configured")
	case b.DataKey != "":
		return root{b.DataKey, dataKeyID(b.DataKey)}, nil
	case b.Secret != "":
		return root{secret: b.Secret}, nil
	}
	return root{}, errors.New("secretbox: no keys configured")
}

// readRoots are the roots a stored value may be under, the sealing root first.
func (b *Box) readRoots() []root {
	var out []root
	add := func(r root) {
		if r.secret == "" {
			return
		}
		for _, have := range out {
			if have == r {
				return
			}
		}
		out = append(out, r)
	}
	if r, err := b.sealingRoot(); err == nil {
		add(r)
	}
	if b == nil {
		return out
	}
	add(root{b.DataKeyPrevious, dataKeyID(b.DataKeyPrevious)})
	add(root{secret: b.Secret})
	add(root{secret: b.PreviousSecret})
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

// Seal encrypts plain with AES-256-GCM under the sealing key. purpose names
// what is sealed ("outgoing-webhook") and owner which row ("<webhook id>").
func (b *Box) Seal(purpose, owner, plain string) (string, error) {
	r, err := b.sealingRoot()
	if err != nil {
		return "", err
	}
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

// Open returns the secret stored as stored. stale is true when it was not
// sealed under the current sealing key (an unsealed value, or an earlier key):
// the caller should store Seal's output instead.
func (b *Box) Open(purpose, owner, stored string) (plain string, stale bool, err error) {
	enc, sealed := strings.CutPrefix(stored, Prefix)
	if !sealed {
		return stored, true, nil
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
			return string(p), i != 0, nil
		}
	}
	return "", false, ErrUnreadable
}
