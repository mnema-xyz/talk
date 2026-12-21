package webhook

import (
	"net/http"

	"github.com/mnema-xyz/talk/v3/internal/db"
	"github.com/mnema-xyz/talk/v3/internal/secretbox"
)

// testBox is the key setup of a server with DATA_KEY.
var testBox = &secretbox.Box{DataKey: "test-data-key-0123456789abcdef0123"}

// newTestDispatcher is NewDispatcher with the keys a server gives it.
func newTestDispatcher(p *db.Pool, client *http.Client, version string) *Dispatcher {
	d := NewDispatcher(p, client, version)
	d.Box = testBox
	return d
}
