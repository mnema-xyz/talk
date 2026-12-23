package httpx

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestRetryAfterRoundsUpOnce(t *testing.T) {
	for d, want := range map[time.Duration]string{2 * time.Second: "2", 2100 * time.Millisecond: "3", time.Millisecond: "1"} {
		if got := retryAfterSeconds(d); got != want {
			t.Fatalf("%v -> %s, want %s", d, got, want)
		}
	}
}

func TestAnErrorIsNeverKeptByACache(t *testing.T) {
	serve := func(write func(http.ResponseWriter)) http.Header {
		rec := httptest.NewRecorder()
		rec.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
		rec.Header().Set("ETag", `"abc"`)
		rec.Header().Set("Last-Modified", "Wed, 21 Oct 2026 07:28:00 GMT")
		write(rec)
		return rec.Header()
	}
	for name, write := range map[string]func(http.ResponseWriter){
		"unexpected failure": func(w http.ResponseWriter) { WriteError(w, errors.New("storage is restarting")) },
		"not found":          func(w http.ResponseWriter) { WriteError(w, ErrNotFound("gone")) },
		"rate limit":         func(w http.ResponseWriter) { WriteRateLimited(w, 0) },
		"bot API":            func(w http.ResponseWriter) { WriteDiscordError(w, ErrUnavailable("down")) },
	} {
		h := serve(write)
		if h.Get("Cache-Control") != "no-store" || h.Get("ETag") != "" || h.Get("Last-Modified") != "" {
			t.Errorf("%s leaves with %v", name, h)
		}
	}
	if h := serve(func(w http.ResponseWriter) { WriteJSON(w, http.StatusOK, 1) }); h.Get("ETag") == "" || h.Get("Cache-Control") == "no-store" {
		t.Errorf("a normal answer keeps its lifetime: %v", h)
	}
}
