package webhook

import (
	"net/http"

	"github.com/mnema-xyz/talk/internal/db"
	"github.com/mnema-xyz/talk/internal/secretbox"
)

// testBox is the key setup of a server without DATA_KEY.
var testBox = &secretbox.Box{Secret: "test-session-secret-0123456789abcdef"}

// newTestDispatcher is NewDispatcher with the keys a server gives it.
func newTestDispatcher(p *db.Pool, client *http.Client, version string) *Dispatcher {
	d := NewDispatcher(p, client, version)
	d.Box = testBox
	return d
}
