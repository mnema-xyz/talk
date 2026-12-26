package emoji

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/media"
)

// failingStore is an object storage that is restarting.
type failingStore struct{ media.Store }

func (failingStore) GetObjectFrom(context.Context, string, int64) (io.ReadCloser, error) {
	return nil, errors.New("storage is restarting")
}

// The address of an emoji never changes, so a browser that kept a failure for
// the lifetime of the picture would show it broken for a year.
func TestAFailureToReadAnEmojiIsNotCached(t *testing.T) {
	h := &Handler{Store: failingStore{}}
	w := httptest.NewRecorder()
	httpx.Handle(func(w http.ResponseWriter, r *http.Request) error {
		return h.writeImage(w, r, "key", TypePNG, strings.Repeat("ab", 32), false)
	})(w, httptest.NewRequest(http.MethodGet, "/", nil))
	if w.Code != http.StatusInternalServerError || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("ETag") != "" {
		t.Errorf("status %d with %v", w.Code, w.Header())
	}
}

func TestWriteImageRevalidatesWithWeakAndListedValidators(t *testing.T) {
	hash := strings.Repeat("ab", 32)
	etag := `"` + hash[:16] + `"`
	for name, inm := range map[string]string{
		"strong": etag,
		"weak":   "W/" + etag,
		"list":   `"other", ` + etag,
		"star":   "*",
	} {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.Header.Set("If-None-Match", inm)
		w := httptest.NewRecorder()
		// A nil store proves the 304 path never reads the object.
		if err := (&Handler{}).writeImage(w, r, "key", TypePNG, hash, false); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if w.Code != http.StatusNotModified {
			t.Errorf("%s: status = %d, want 304", name, w.Code)
		}
	}
	for _, inm := range []string{`"other"`, `W/"other"`, ""} {
		if etagMatches([]string{inm}, etag) {
			t.Errorf("If-None-Match %q must not match", inm)
		}
	}
}
