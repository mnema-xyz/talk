//go:build integration

package server

import (
	"io"
	"net/http"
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

	ended := make(chan int, 8)
	var senders []*io.PipeWriter
	for range 8 {
		body, sender := io.Pipe()
		senders = append(senders, sender)
		go func() { ended <- admin.do(http.MethodPost, "/api/channels/"+general+"/upload", body, form).status }()
		if _, err := io.WriteString(sender, file); err != nil {
			t.Fatal(err)
		}
	}
	// The client may still be sending the last request's head.
	for i := 0; admin.do(http.MethodPost, "/api/users/me/avatar", strings.NewReader("--b--"), form).status != http.StatusTooManyRequests; i++ {
		if i == 40 {
			t.Fatal("eight uploads are running and a ninth is not refused")
		}
		time.Sleep(50 * time.Millisecond)
	}
	id := uuid.NewString()
	for _, route := range []string{
		"POST /api/channels/" + general + "/upload", "POST /api/channels/" + general + "/attachments", "POST /api/users/me/avatar", "PUT /api/users/me/banner",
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
	for _, sender := range senders {
		_, _ = io.WriteString(sender, "\r\n--b--\r\n")
		_ = sender.Close()
	}
	for range senders {
		select {
		case status := <-ended:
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
