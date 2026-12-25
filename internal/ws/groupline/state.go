package groupline

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"errors"
)

// Run tells one Line from every other one. The caller draws it at random for
// each Line, so nothing a page kept from before a restart of the server, or
// from an earlier call in the same Talk, can ever be taken for the current
// state (rule 11).
type Run [16]byte

// Proof is the one-way hash of a group state that only its members can make.
// It proves that a page holds the state, so the server never passes it on; it
// tells the others the Name instead (rule 2).
type Proof [32]byte

// Name is what everybody may know of a state.
type Name [32]byte

// PackageID is the SHA-256 of a key package. A commit names with it exactly
// the package it let in.
type PackageID [32]byte

// Claim says which state a page holds.
type Claim struct {
	Run    Run    `json:"run"`
	Number uint64 `json:"number"`
	Proof  Proof  `json:"proof"`
}

const nameDomain = "mnema-group-name-v1"

// Name is the SHA-256 over the domain, the run, the number (8 bytes, big
// endian) and the proof. The number is part of it, and no number is given
// twice, so a state that was left has no name that could come back (rule 1).
func (c Claim) Name() Name {
	h := sha256.New()
	h.Write([]byte(nameDomain))
	h.Write(c.Run[:])
	h.Write(binary.BigEndian.AppendUint64(nil, c.Number))
	h.Write(c.Proof[:])
	return Name(h.Sum(nil))
}

func (c Claim) equal(o Claim) bool {
	return c.Run == o.Run && c.Number == o.Number && subtle.ConstantTimeCompare(c.Proof[:], o.Proof[:]) == 1
}

// PackageIDOf names a key package.
func PackageIDOf(pkg []byte) PackageID { return sha256.Sum256(pkg) }

var errLength = errors.New("groupline: wrong length")

func encode(b []byte) ([]byte, error) {
	return base64.StdEncoding.AppendEncode(nil, b), nil
}

// decode fills dst with exactly as many bytes as it has room for.
func decode(dst, text []byte) error {
	raw, err := base64.StdEncoding.Strict().DecodeString(string(text))
	if err != nil {
		return err
	}
	if len(raw) != len(dst) {
		return errLength
	}
	copy(dst, raw)
	return nil
}

func (r Run) MarshalText() ([]byte, error)       { return encode(r[:]) }
func (p Proof) MarshalText() ([]byte, error)     { return encode(p[:]) }
func (n Name) MarshalText() ([]byte, error)      { return encode(n[:]) }
func (p PackageID) MarshalText() ([]byte, error) { return encode(p[:]) }

func (r *Run) UnmarshalText(b []byte) error       { return decode(r[:], b) }
func (p *Proof) UnmarshalText(b []byte) error     { return decode(p[:], b) }
func (n *Name) UnmarshalText(b []byte) error      { return decode(n[:], b) }
func (p *PackageID) UnmarshalText(b []byte) error { return decode(p[:], b) }
