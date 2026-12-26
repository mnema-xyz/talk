package webhook

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/media"
	"github.com/mnema-xyz/talk/v4/internal/perm/permtest"
)

// refusal is what the sender of r reads when the webhook does not take it.
func refusal(t *testing.T, h *Handler, r *http.Request, uploader uuid.UUID) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	_, err := h.readRequest(httptest.NewRecorder(), r, uploader)
	if err == nil {
		t.Fatal("the request was taken")
	}
	writeFailure(w, err)
	return w
}

func wantWait(t *testing.T, w *httptest.ResponseRecorder) {
	t.Helper()
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" || !strings.Contains(w.Body.String(), `"retry_after":5`) {
		t.Errorf("answer %d, Retry-After %q, %s; want a 429 with a waiting time", w.Code, w.Header().Get("Retry-After"), w.Body)
	}
}

func TestALargeBodyWithoutAPlaceIsToldToWait(t *testing.T) {
	const size = 100 << 10
	post := func(announced int64) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"content":"`+strings.Repeat("a", size)+`"}`))
		r.ContentLength = announced
		r.Header.Set("Content-Type", "application/json")
		return r
	}
	for range 8 { // all places of this address
		done, err := httpx.BoundJSONBody(post(size))
		if err != nil {
			t.Fatal(err)
		}
		defer done()
	}
	for _, announced := range []int64{size, -1} {
		wantWait(t, refusal(t, &Handler{}, post(announced), uuid.New()))
	}
}

type panicking struct{}

func (panicking) Read([]byte) (int, error) { panic("while the form is read") }

func TestAFormKeepsItsPlaceOnlyWhileItIsRead(t *testing.T) {
	h := &Handler{Media: &media.Handler{Perms: permtest.NewFixture().Service(), MaxUploadBytes: 1 << 20, InFlight: httpx.NewInFlight("test", 1, 2)}}
	hook := uuid.New()
	form := func(body io.Reader) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/", body)
		r.Header.Set("Content-Type", "multipart/form-data; boundary=b")
		return r
	}
	func() {
		defer func() { _ = recover() }()
		_, _ = h.readRequest(httptest.NewRecorder(), form(panicking{}), hook)
		t.Error("the form did not panic")
	}()
	if w := refusal(t, h, form(strings.NewReader("--b\r\nContent-Disp")), hook); w.Code != http.StatusBadRequest {
		t.Errorf("a broken form after a panic: %d %s", w.Code, w.Body)
	}
	const hello = "--b\r\nContent-Disposition: form-data; name=\"content\"\r\n\r\nhello\r\n--b--\r\n"
	req, err := h.readRequest(httptest.NewRecorder(), form(strings.NewReader(hello)), hook)
	if err != nil || req.payload.Content != "hello" {
		t.Fatalf("a good form: %v", err)
	}
	wantWait(t, refusal(t, h, form(strings.NewReader(hello)), hook)) // the first is not stored yet
	req.release()
	if _, err := h.readRequest(httptest.NewRecorder(), form(strings.NewReader(hello)), hook); err != nil {
		t.Fatalf("after the first one was stored: %v", err)
	}
}
