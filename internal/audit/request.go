package audit

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"unicode"
)

// request is what an entry keeps of a request body.
type request struct {
	fields map[string]any
	// repeated holds every value of the fields the body names more than once.
	repeated map[string][]any
	// mark says why fields is missing (request_unparsed, request_truncated).
	mark string
}

func shouldSkipBody(r *http.Request, noBody bool) bool {
	if noBody || r.Body == nil {
		return true
	}
	if r.Body == http.NoBody {
		return true
	}
	return strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/")
}

// peekRequest reads the body for the entry and puts it back for the handler.
// It is read whatever the Content-Type says: the handler may decode it
// regardless, and an entry must not lose its request to a mislabelled one.
// Anything that is not a JSON object, or does not fit in the limit, is marked
// instead of dropped silently.
func peekRequest(r *http.Request, noBody bool) request {
	if shouldSkipBody(r, noBody) {
		return request{}
	}
	head, err := io.ReadAll(io.LimitReader(r.Body, maxRequestBody+1))
	// Whatever was read goes back in front of the rest, even after a read
	// error, so the handler sees the same bytes (and the same error) as without us.
	r.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(head), r.Body), r.Body}
	switch {
	case err != nil:
		return request{mark: "request_unparsed"}
	case len(head) > maxRequestBody:
		return request{mark: "request_truncated"}
	case len(bytes.TrimSpace(head)) == 0:
		return request{}
	}
	req, err := decodeRequest(head)
	if err != nil {
		return request{mark: "request_unparsed"}
	}
	return req
}

// decodeRequest reads the object the way a handler decodes it into its struct:
// a field matches in any letter case, the last one wins, and a null leaves an
// earlier value alone. That last rule depends on the type of the handler's
// field, so a body that names a field twice also keeps all of its values.
func decodeRequest(body []byte) (request, error) {
	var valid map[string]json.RawMessage
	if err := json.Unmarshal(body, &valid); err != nil || valid == nil {
		return request{}, err
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	if _, err := dec.Token(); err != nil {
		return request{}, err
	}
	req := request{fields: make(map[string]any, len(valid)), repeated: map[string][]any{}}
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return request{}, err
		}
		var val any
		if err := dec.Decode(&val); err != nil {
			return request{}, err
		}
		req.add(foldKey(key.(string)), val)
	}
	return req, nil
}

// add takes the next field of the body.
func (req *request) add(name string, val any) {
	before, again := req.fields[name]
	if !again {
		req.fields[name] = val
		return
	}
	if req.repeated[name] == nil {
		req.repeated[name] = []any{before}
	}
	req.repeated[name] = append(req.repeated[name], val)
	if val != nil {
		req.fields[name] = val
	}
}

// foldKey is the lower-case form of a key under the folding encoding/json uses
// (it also matches the few letters outside ASCII that fold to an ASCII one).
func foldKey(key string) string {
	return strings.Map(func(r rune) rune {
		for {
			next := unicode.SimpleFold(r)
			if next <= r {
				return unicode.ToLower(next)
			}
			r = next
		}
	}, key)
}

// addTo keeps the path parameters and the request (or the mark saying why it
// is missing) with the entry.
func (req request) addTo(e *Entry, params map[string]string) {
	if len(params) > 0 {
		e.Details["params"] = params
	}
	if req.mark != "" {
		e.Details[req.mark] = true
	}
	if req.fields != nil {
		e.Details["request"] = req.fields
	}
	if len(req.repeated) > 0 {
		e.Details["request_repeated"] = req.repeated
	}
}
