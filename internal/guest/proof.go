package guest

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"math/bits"
	"sync"
	"time"
)

// The proof of work in front of the door. It proves no human, it only makes
// each question about a code cost something: proofTasks tasks, each a number
// that gives the SHA-256 of "challenge . task byte . number (4 bytes, big
// endian)" at least proofBits leading zero bits.
const (
	proofTasks = 16
	proofBits  = 13
	proofLife  = 5 * time.Minute
	// maxProofs bounds the solved challenges remembered. Beyond it the oldest is
	// forgotten and could be used again: that spares somebody who solved more
	// than all of these one more solution. Refusing instead would let them shut
	// the door for everybody.
	maxProofs = 1 << 16

	proofBody = 16 + 8 // random, end
	proofMAC  = 16
)

// proofs hands out challenges and accepts each solved one once. The challenge
// carries its end and a signature with a key drawn at the start of the server,
// so nothing is kept for those nobody solves.
type proofs struct {
	key  [32]byte
	now  func() time.Time
	mu   sync.Mutex
	used map[[proofBody]byte]bool
	// order are the used ones as they came, the oldest first.
	order []usedProof
}

type usedProof struct {
	body [proofBody]byte
	at   time.Time
}

func newProofs() *proofs {
	p := &proofs{now: time.Now, used: map[[proofBody]byte]bool{}}
	mustRandom(p.key[:])
	return p
}

func (p *proofs) challenge() string {
	var body [proofBody]byte
	mustRandom(body[:16])
	binary.BigEndian.PutUint64(body[16:], uint64(p.now().Add(proofLife).UnixNano()))
	return base64.RawURLEncoding.EncodeToString(append(body[:], p.sign(body[:])...))
}

func (p *proofs) sign(body []byte) []byte {
	mac := hmac.New(sha256.New, p.key[:])
	mac.Write(body)
	return mac.Sum(nil)[:proofMAC]
}

// accept reports whether solution solves a challenge of ours that is neither
// too old nor used before, and uses it up.
func (p *proofs) accept(challenge string, solution []uint32) bool {
	raw, err := base64.RawURLEncoding.DecodeString(challenge)
	if err != nil || len(raw) != proofBody+proofMAC || len(solution) != proofTasks {
		return false
	}
	body := [proofBody]byte(raw)
	end := time.Unix(0, int64(binary.BigEndian.Uint64(body[16:])))
	if !hmac.Equal(raw[proofBody:], p.sign(body[:])) || !p.now().Before(end) {
		return false
	}
	for task, number := range solution {
		if !solves(challenge, byte(task), number) {
			return false
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.used[body] {
		return false
	}
	now := p.now()
	for len(p.order) > 0 && (len(p.order) >= maxProofs || !now.Before(p.order[0].at.Add(proofLife))) {
		delete(p.used, p.order[0].body)
		p.order = p.order[1:]
	}
	p.used[body] = true
	p.order = append(p.order, usedProof{body, now})
	return true
}

func solves(challenge string, task byte, number uint32) bool {
	sum := sha256.Sum256(binary.BigEndian.AppendUint32(append([]byte(challenge), task), number))
	return bits.LeadingZeros16(binary.BigEndian.Uint16(sum[:2])) >= proofBits
}

// mustRandom fills b; crypto/rand never fails (it ends the process instead).
func mustRandom(b []byte) { _, _ = rand.Read(b) }
