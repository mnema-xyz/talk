package sfu

import (
	"errors"
	"net/netip"
	"strconv"
	"strings"

	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
)

// vetAnswerCandidates removes the ICE candidates an answer SDP carries that the
// trickle path would have refused (unspecified, multicast, link-local, loopback
// and name addresses, malformed or oversized lines) and every new candidate
// beyond the peer's budget (one already counted is removed, as Pion has it already). Pion adds the candidates of a remote description to its
// ICE agent as they are, so without this an answer would sidestep the vetting
// and the cap that AddRemoteCandidate applies, and make the server probe
// addresses the member chose.
//
// The SDP is parsed with the parser Pion itself uses and written back from the
// parsed form, so what is vetted is exactly what Pion would read, whatever line
// endings or stray characters the sender chose. An SDP that does not parse is
// refused. Dropped candidates are logged like trickled ones.
//
// The media sections and the SSRC lines are vetted on the same parsed form
// (vetAnswerSections, vetAnswerSSRCs), before any candidate is counted.
//
// It also returns the keys it newly counted, for forgetAnswerCandidates when
// Pion then refuses the answer.
func (p *Peer) vetAnswerCandidates(raw string) (string, []string, error) {
	var desc sdp.SessionDescription
	if err := desc.Unmarshal([]byte(raw)); err != nil {
		return "", nil, err
	}
	if p.PC != nil {
		if err := vetAnswerSections(&desc, p.PC.PendingLocalDescription()); err != nil {
			return "", nil, err
		}
	}
	if err := vetAnswerSSRCs(&desc); err != nil {
		return "", nil, err
	}
	p.candMu.Lock()
	defer p.candMu.Unlock()
	var added []string
	desc.Attributes = p.keepVettedCandidates(desc.Attributes, &added)
	for _, media := range desc.MediaDescriptions {
		media.Attributes = p.keepVettedCandidates(media.Attributes, &added)
	}
	out, err := desc.Marshal()
	return string(out), added, err
}

// forgetAnswerCandidates takes back the candidates of an answer Pion did not
// accept: they never reached it, so a later answer or a trickled copy must
// still be able to bring them.
func (p *Peer) forgetAnswerCandidates(keys []string) {
	p.candMu.Lock()
	defer p.candMu.Unlock()
	for _, key := range keys {
		delete(p.cands.seen, key)
	}
}

// keepVettedCandidates filters candidate attributes. The caller holds candMu.
func (p *Peer) keepVettedCandidates(attrs []sdp.Attribute, added *[]string) []sdp.Attribute {
	kept := attrs[:0]
	for _, a := range attrs {
		if a.Key != "candidate" {
			kept = append(kept, a)
			continue
		}
		key, err := vetCandidateKey(a.Value, p.candPolicy())
		if err != nil {
			p.candidateDropped(err)
			continue
		}
		if p.candidateKnown(key) {
			// Pion has it from an earlier description; it is not handed over
			// again.
			continue
		}
		if p.takeCandidateBudget(key) != nil {
			continue
		}
		if key != "" {
			*added = append(*added, key)
		}
		kept = append(kept, a)
	}
	return kept
}

// errAnswerSections refuses an answer whose media sections are not the ones of
// the offer it answers.
var errAnswerSections = errors.New("sfu: the answer's media sections are not the offer's")

// vetAnswerSections checks that an answer has the media sections of the offer
// the SFU made: as many, in the same order, under the same mids. An answer is
// a reply to that offer section by section; one with sections of its own would
// have the connection set up media the SFU never offered, and would let the
// client choose how many sections the connection counts. Without an offer
// outstanding there is nothing to compare with, and the connection refuses the
// answer itself.
func vetAnswerSections(desc *sdp.SessionDescription, offer *webrtc.SessionDescription) error {
	if offer == nil {
		return nil
	}
	var offered sdp.SessionDescription
	if err := offered.Unmarshal([]byte(offer.SDP)); err != nil {
		return err
	}
	if len(desc.MediaDescriptions) != len(offered.MediaDescriptions) {
		return errAnswerSections
	}
	for i, media := range desc.MediaDescriptions {
		mid, _ := media.Attribute("mid")
		want, _ := offered.MediaDescriptions[i].Attribute("mid")
		if mid != want {
			return errAnswerSections
		}
	}
	return nil
}

// errAnswerSSRCs refuses an answer whose SSRC lines do not describe one stream
// per media section.
var errAnswerSSRCs = errors.New("sfu: the answer's SSRC lines do not describe one stream per media section")

// vetAnswerSSRCs checks the SSRC lines of an answer before Pion reads them.
// Every media section the SFU offers carries one stream: a microphone, one
// screen layer, one camera layer (the layers are sections of their own). So a
// section of the answer may name one SSRC, and next to it only the SSRCs an
// a=ssrc-group line ties to it as its retransmission (FID) or its error
// correction (FEC-FR). That is what browsers write: one SSRC, or one pair per
// group, also on a section they only receive on (Firefox).
//
// Streams can also be named without SSRC lines: Pion starts one receive track
// per a=rid line of a section that has an a=msid. The SFU never offers
// simulcast (layers are sections of their own), so a section with an a=rid or
// a=simulcast line is refused, or one section could start any number of tracks.
//
// A section that names two streams, a group that is not one of those pairs,
// or an SSRC that appears in two sections is refused whole: Pion would start
// a receiver per stream it reads there, and the SFU has one per section. A
// refused answer leaves the offer outstanding like any other answer that
// cannot be applied.
func vetAnswerSSRCs(desc *sdp.SessionDescription) error {
	seen := map[uint32]struct{}{}
	for _, media := range desc.MediaDescriptions {
		ids, ok := sectionSSRCs(media.Attributes)
		if !ok {
			return errAnswerSSRCs
		}
		for id := range ids {
			if _, dup := seen[id]; dup {
				return errAnswerSSRCs
			}
			seen[id] = struct{}{}
		}
	}
	return nil
}

// sectionSSRCs returns the SSRCs one media section names, and whether they
// are one stream: at most one of them is not the second member of a group.
func sectionSSRCs(attrs []sdp.Attribute) (map[uint32]struct{}, bool) {
	ids := map[uint32]struct{}{}
	repairs := map[uint32]struct{}{}
	for _, a := range attrs {
		switch a.Key {
		case "rid", "simulcast":
			return nil, false
		case "ssrc":
			id, _, _ := strings.Cut(a.Value, " ")
			ssrc, ok := parseSSRC(id)
			if !ok {
				return nil, false
			}
			ids[ssrc] = struct{}{}
		case "ssrc-group":
			primary, repair, ok := ssrcPair(a.Value)
			if !ok {
				return nil, false
			}
			ids[primary] = struct{}{}
			ids[repair] = struct{}{}
			repairs[repair] = struct{}{}
		}
	}
	primaries := 0
	for id := range ids {
		if _, repair := repairs[id]; !repair {
			primaries++
		}
	}
	// No primary at all means the groups name each other in a circle.
	return ids, primaries == 1 || len(ids) == 0
}

// ssrcPair reads "FID a b" or "FEC-FR a b": a stream and the SSRC that
// repairs it. It reads the line the way the connection does, split at single
// spaces into exactly three parts: a line the two would read differently
// (another separator, a second space) is refused, not interpreted.
func ssrcPair(value string) (primary, repair uint32, ok bool) {
	f := strings.Split(value, " ")
	if len(f) != 3 || (f[0] != "FID" && f[0] != "FEC-FR") {
		return 0, 0, false
	}
	primary, okA := parseSSRC(f[1])
	repair, okB := parseSSRC(f[2])
	return primary, repair, okA && okB && primary != repair
}

// parseSSRC reads an SSRC written as a plain decimal number: no sign, no
// leading zero, no space, so that it is the same number to every reader.
func parseSSRC(s string) (uint32, bool) {
	n, err := strconv.ParseUint(s, 10, 32)
	return uint32(n), err == nil && strconv.FormatUint(n, 10) == s
}

// unspecifiedAddress reports 0.0.0.0 or ::. Browsers that hide the host
// address send it as the related address of a srflx candidate (raddr 0.0.0.0
// rport 0); it only says "not disclosed" and is never probed.
func unspecifiedAddress(host string) bool {
	addr, err := netip.ParseAddr(host)
	return err == nil && addr.Unmap().IsUnspecified()
}

func isDisallowedAddr(addr netip.Addr) bool {
	switch {
	case addr.IsUnspecified(), addr.IsMulticast():
		return true
	case addr.IsLinkLocalUnicast(), addr.IsLinkLocalMulticast():
		return true
	case addr.Is6() && addr != netip.IPv6Loopback():
		// IPv4 can be smuggled inside these IPv6 forms, past every IPv4 check
		// (NAT64 64:ff9b::10.0.0.1, 6to4 2002:0a00:0001::, ...). Real clients
		// never announce them as host candidates, so refuse the prefixes.
		for _, p := range embeddedV4Prefixes {
			if p.Contains(addr) {
				return true
			}
		}
	}
	return false
}

// embeddedV4Prefixes are IPv6 prefixes that carry an IPv4 address. ::ffff:0:0/96
// (mapped) is handled by Unmap before the checks.
var embeddedV4Prefixes = []netip.Prefix{
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("::ffff:0:0:0/96"),
}

// reservedV4Prefixes are IPv4 ranges that are not public unicast; refused
// unless private candidates are opted in.
var reservedV4Prefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

func isReservedV4(addr netip.Addr) bool {
	for _, p := range reservedV4Prefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// routableCandidateAddress accepts an IP literal that is not unspecified,
// multicast, link-local, (unless policy.Loopback) loopback or (unless
// policy.Private) private. A name,
// including *.local, is refused.
func routableCandidateAddress(host string, policy candidatePolicy) bool {
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	if isDisallowedAddr(addr) {
		return false
	}
	if (isPrivateAddr(addr) || isReservedV4(addr)) && !policy.Private {
		return false
	}
	return policy.Loopback || !addr.IsLoopback()
}

// errNotAnAnswer refuses a description that is not typed "answer".
var errNotAnAnswer = errors.New("sfu: the description is not an answer")

// requireAnswerType refuses a description the client did not type "answer".
// The type comes from the client, and an "offer" is legal for Pion in the
// stable state: it would skip the answer pinning and make the connection take
// the client's sections as an offer.
func requireAnswerType(answer webrtc.SessionDescription) error {
	if answer.Type != webrtc.SDPTypeAnswer {
		return errNotAnAnswer
	}
	return nil
}

// remoteState is the remote description of a connection, taken before an
// answer to tell whether a refused answer was applied nonetheless. Pion
// replaces the description whenever it applies an answer. The signaling state
// is deliberately not part of it: the server's next offer changes that state
// on its own, at any time.
type remoteState struct {
	current *webrtc.SessionDescription
}

func remoteStateOf(pc *webrtc.PeerConnection) remoteState {
	return remoteState{pc.CurrentRemoteDescription()}
}

func (s remoteState) unchanged(pc *webrtc.PeerConnection) bool {
	return pc.CurrentRemoteDescription() == s.current
}
