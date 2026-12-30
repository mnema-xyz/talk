package voicetext

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptrace"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
)

// maxAnswer bounds what is read from the program. Five minutes of speech are
// a few thousand letters.
const maxAnswer = 64 << 10

type kind int

const (
	// answered: the program is done with this file. An empty text means there
	// is none.
	answered kind = iota
	// gaveUp: it worked on the file and did not get there (too slow, silent,
	// killed). That costs a try.
	gaveUp
	// unreachable: it could not work (missing, busy, out of memory, badly set
	// up). That costs nothing.
	unreachable
)

type result struct {
	kind   kind
	text   string
	reason string // for the log: never anything the program sent
}

// program is the client of cmd/transcriber.
type program struct {
	url, token string
	client     *http.Client
}

func newProgram(url, token string) *program {
	return &program{
		url:   strings.TrimRight(url, "/") + "/v1/transcribe",
		token: token,
		client: &http.Client{
			// No proxy and no redirect: the token and the sound go to the
			// configured address only. No kept connection, so a program that
			// is gone shows as one that cannot be reached.
			Transport:     &http.Transport{DisableKeepAlives: true},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

// transcribe sends one voice message and waits at most timeout for the answer.
func (p *program) transcribe(ctx context.Context, timeout time.Duration, sound []byte) result {
	job, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var connected atomic.Bool
	trace := &httptrace.ClientTrace{GotConn: func(httptrace.GotConnInfo) { connected.Store(true) }}
	req, err := http.NewRequestWithContext(httptrace.WithClientTrace(job, trace), http.MethodPost, p.url, bytes.NewReader(sound))
	if err != nil {
		return result{kind: unreachable, reason: "address"}
	}
	req.Header.Set("Authorization", "Bearer "+p.token)
	req.Header.Set("Content-Type", "audio/mp4")
	res, err := p.client.Do(req)
	if err != nil {
		switch {
		case ctx.Err() != nil:
			return result{kind: unreachable, reason: "shutting down"}
		case !connected.Load(): // no address, nothing listens, no TLS
			return result{kind: unreachable, reason: "not reached"}
		}
		return result{kind: gaveUp, reason: "no answer"}
	}
	defer res.Body.Close()
	return read(res)
}

func read(res *http.Response) result {
	status := "status " + strconv.Itoa(res.StatusCode)
	switch res.StatusCode {
	case http.StatusOK:
		var body struct {
			Text string `json:"text"`
		}
		if err := json.NewDecoder(io.LimitReader(res.Body, maxAnswer)).Decode(&body); err != nil {
			return result{kind: unreachable, reason: "unreadable answer"}
		}
		return result{kind: answered, text: oneLine(body.Text)}
	case http.StatusUnprocessableEntity, http.StatusRequestEntityTooLarge:
		return result{kind: answered, reason: status}
	case http.StatusGatewayTimeout:
		return result{kind: gaveUp, reason: status}
	}
	// 503 busy, 507 no memory, 502 no model, 401 and 404 and all the rest.
	return result{kind: unreachable, reason: status}
}

// oneLine keeps valid text on one line, without control characters (the
// database takes no NUL) and without the marks that turn its direction. A
// text that shows nothing is none.
func oneLine(s string) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case unicode.IsControl(r), unicode.IsSpace(r):
			return ' '
		case unicode.Is(unicode.Bidi_Control, r):
			return -1
		}
		return r
	}, strings.ToValidUTF8(s, ""))
	if !strings.ContainsFunc(s, shows) {
		return ""
	}
	return strings.Join(strings.Fields(s), " ")
}

// shows says whether r can be seen: a letter, number, punctuation or symbol,
// but not one with a blank glyph (Hangul fillers, braille blank).
func shows(r rune) bool {
	switch r {
	case 0x115f, 0x1160, 0x2800, 0x3164, 0xffa0:
		return false
	}
	return unicode.In(r, unicode.L, unicode.N, unicode.P, unicode.S)
}
