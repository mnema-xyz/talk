package groupline

import (
	"bytes"
	"encoding/json"
	"errors"
	"time"
)

// Limits of what a page may hand in besides commits.
const (
	// MaxPackage leaves room above the 479 bytes the largest package of an honest
	// page has. A commit holds the packages it lets in, and every welcome the leaves
	// they brought: six of 4 KiB filled a commit, and then nobody was let in.
	MaxPackage   = 640
	MaxProposal  = 4 << 10
	MaxHeartbeat = 256
)

// ErrInvalid is returned for a message no honest page sends. It changes nothing.
var ErrInvalid = errors.New("groupline: invalid message")

// Receive handles the body of a message a page sent. A message of a connection
// that has no seat (any more) is nothing special: it was on its way.
func (l *Line) Receive(now time.Time, conn Conn, kind string, body []byte) ([]Out, error) {
	s := l.seatAt(conn)
	if s == nil {
		return nil, nil
	}
	s.seen = now
	switch kind {
	case KindProof:
		return receive(body, always, func(m Prove) []Out { return l.prove(now, s, m) })
	case KindOffer:
		return receive(body, func(m Offer) bool { return isUsablePackage(m.Package) }, func(m Offer) []Out { return l.offer(now, s, m) })
	case KindPropose:
		return receive(body, func(m Propose) bool { return fits(m.Proposal, MaxProposal) }, func(m Propose) []Out { return l.propose(now, s, m) })
	case KindCommit:
		return receive(body, always, func(m Commit) []Out { return l.commit(now, s, m) })
	case KindComplain:
		return receive(body, always, func(m Complain) []Out { return l.complain(now, s, m) })
	case KindBeat:
		return receive(body, func(m Beat) bool { return fits(m.Heartbeat, MaxHeartbeat) }, func(m Beat) []Out { return l.heartbeat(now, s, m) })
	}
	return nil, ErrInvalid
}

// DecodeEnter reads the group's part of a voice_join.
func DecodeEnter(body []byte) (Enter, error) {
	m, ok := parse[Enter](body)
	if !ok || !isUsablePackage(m.Package) {
		return Enter{}, ErrInvalid
	}
	return m, nil
}

func receive[M any](body []byte, valid func(M) bool, do func(M) []Out) ([]Out, error) {
	m, ok := parse[M](body)
	if !ok || !valid(m) {
		return nil, ErrInvalid
	}
	return do(m), nil
}

func always[M any](M) bool { return true }

func fits(b []byte, limit int) bool { return len(b) > 0 && len(b) <= limit }

// parse reads one JSON object. null is none: a missing body must not pass for an empty message.
func parse[M any](body []byte) (m M, ok bool) {
	if body = bytes.TrimSpace(body); len(body) == 0 || body[0] != '{' {
		return m, false
	}
	err := json.Unmarshal(body, &m)
	return m, err == nil
}
