package httpx

import (
	"io"
	"net/http"
)

// smallJSONBody is the size up to which a JSON body is not counted: nearly all
// of them, and even many at once stay small.
const smallJSONBody = 64 << 10

// largeJSONBodies bounds the larger ones in flight, per client address and in
// total: a decoder keeps the whole body in memory until its last byte arrived.
var largeJSONBodies = NewInFlight("large_body", 8, 32)

// BoundJSONBody counts the request's body as one of the large JSON bodies in
// flight until the returned func is called. A body that is announced to be
// large needs its place at once; one of unknown length (a proxy may leave it
// out) needs it when it turns out to be large, and its read fails without one.
func BoundJSONBody(r *http.Request) (done func(), err error) {
	if r.Body == nil || r.Body == http.NoBody || r.ContentLength >= 0 && r.ContentLength <= smallJSONBody {
		return func() {}, nil
	}
	acquire := func() (func(), error) { return largeJSONBodies.Acquire(r.Context(), ClientIPKey(r)) }
	if r.ContentLength > 0 {
		return acquire()
	}
	body := &unknownBody{ReadCloser: r.Body, acquire: acquire, release: func() {}}
	r.Body = body
	return func() { body.release() }, nil
}

// unknownBody is a body of unknown length that takes its place once it is large.
type unknownBody struct {
	io.ReadCloser
	n       int
	acquire func() (func(), error)
	release func()
}

func (b *unknownBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if b.n += n; b.n > smallJSONBody && b.acquire != nil {
		release, refused := b.acquire()
		if refused != nil {
			return 0, refused
		}
		b.release, b.acquire = release, nil
	}
	return n, err
}
