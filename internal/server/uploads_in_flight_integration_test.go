//go:build integration

package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptrace"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// An upload holds memory while its client keeps sending, so a member has only
// so many at the same time, over all routes that take a file.
func TestOneMemberHasABoundedNumberOfUploadsInFlight(t *testing.T) {
	a := newApp(t, true)
	admin := a.seedAdmin()
	general := a.createChannel(admin, "general", "text").String()
	form := map[string]string{"Content-Type": "multipart/form-data; boundary=b"}
	const file = "--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\nContent-Type: text/plain\r\n\r\nhello"

	var uploads []slowUpload
	for range 8 {
		uploads = append(uploads, startUpload(t, admin, "/api/channels/"+general+"/upload", form, file))
	}
	id := uuid.NewString()
	for _, route := range []string{
		"POST /api/channels/" + general + "/upload", "POST /api/channels/" + general + "/attachments", "POST /api/channels/" + general + "/voice-messages", "POST /api/users/me/avatar", "PUT /api/users/me/banner",
		"POST /api/wiki/images", "POST /api/events/" + id + "/cover", "POST /api/admin/webhooks/" + id + "/avatar", "POST /api/admin/bots/" + id + "/avatar", "PUT /api/admin/community/icon",
	} {
		method, path, _ := strings.Cut(route, " ")
		if res := admin.do(method, path, strings.NewReader(file+"\r\n--b--\r\n"), form); res.status != http.StatusTooManyRequests {
			t.Errorf("%s with 8 uploads running: %d %s", route, res.status, res.body)
		}
	}
	bob := a.register(admin, "bob")
	if res := bob.do(http.MethodPost, "/api/channels/"+general+"/upload", strings.NewReader(file+"\r\n--b--\r\n"), form); res.status != http.StatusCreated {
		t.Errorf("another member's upload: %d %s", res.status, res.body)
	}
	for _, u := range uploads {
		_, _ = io.WriteString(u.sender, "\r\n--b--\r\n")
		_ = u.sender.Close()
	}
	for _, u := range uploads {
		select {
		case status := <-u.status:
			if status != http.StatusCreated {
				t.Errorf("a slow upload ended with %d", status)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("a slow upload did not end")
		}
	}
	if res := admin.do(http.MethodPost, "/api/channels/"+general+"/upload", strings.NewReader(file+"\r\n--b--\r\n"), form); res.status != http.StatusCreated {
		t.Errorf("after the others ended: %d %s", res.status, res.body)
	}
}

// slowUpload is an upload whose body the test is still sending.
type slowUpload struct {
	sender *io.PipeWriter
	status <-chan int // 0 when the request failed
}

// startUpload sends the start of an upload and returns once the server reads its
// body. The request has its place by then: the server says "100 Continue" only
// with the first read. An upload still open when the test ends is broken off, so
// that closing the server does not wait for it.
func startUpload(t *testing.T, c *client, path string, hdr map[string]string, start string) slowUpload {
	t.Helper()
	body, sender := io.Pipe()
	reading, status, done := make(chan struct{}), make(chan int, 1), make(chan struct{})
	ctx, cancel := context.WithCancel(httptrace.WithClientTrace(context.Background(),
		&httptrace.ClientTrace{Got100Continue: func() { close(reading) }}))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.a.srv.URL+path, body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", c.a.origin())
	req.Header.Set("Expect", "100-continue")
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	go func() {
		defer close(done)
		res, err := c.http.Do(req)
		if err != nil {
			status <- 0
			return
		}
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
		status <- res.StatusCode
	}()
	t.Cleanup(func() {
		cancel()
		_ = sender.CloseWithError(context.Canceled)
		<-done
	})
	select {
	case <-reading:
	case code := <-status:
		t.Fatalf("an upload ended with %d before the server read it", code)
	case <-time.After(20 * time.Second):
		t.Fatal("the server does not read an upload")
	}
	if _, err := io.WriteString(sender, start); err != nil {
		t.Fatal(err)
	}
	return slowUpload{sender: sender, status: status}
}
