package media

import (
	"encoding/base64"
	"fmt"
	"io"
	"net/http"

	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

const voicePeaksLen = 64

// readVoiceForm reads the whole recording and its peaks before any repack
// place is taken. The client's file name is ignored.
func readVoiceForm(r *http.Request) (raw, peaks []byte, fields map[string]string, err error) {
	if err = parseMultipartForm(r, voicefile.MaxBytes); err != nil {
		return nil, nil, nil, err
	}
	if r.FormValue("content") != "" {
		return nil, nil, nil, httpx.ErrInvalidInput("a voice message has no text")
	}
	if peaks, err = readPeaks(r.FormValue("peaks")); err != nil {
		return nil, nil, nil, err
	}
	if raw, err = readVoiceFile(r); err != nil {
		return nil, nil, nil, err
	}
	fields = map[string]string{
		"parent_id":        r.FormValue("parent_id"),
		"reply_to_id":      r.FormValue("reply_to_id"),
		"lifetime_seconds": r.FormValue("lifetime_seconds"),
		"nonce":            r.FormValue("nonce"),
	}
	return raw, peaks, fields, nil
}

// readPeaks takes the 64 loudness bytes in base64, the form in which an
// answer carries them: a browser's text field cannot hold raw bytes.
func readPeaks(s string) ([]byte, error) {
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil || len(b) != voicePeaksLen {
		return nil, httpx.ErrInvalidInput("peaks must be 64 bytes")
	}
	return b, nil
}

// readVoiceFile reads the file part to its end, or one byte past the limit.
func readVoiceFile(r *http.Request) ([]byte, error) {
	file, _, err := r.FormFile("file")
	if err != nil {
		return nil, httpx.ErrInvalidInput("file file is required")
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, voicefile.MaxBytes+1))
	switch {
	case err != nil:
		return nil, httpx.ErrInvalidInput("invalid multipart form")
	case len(raw) > voicefile.MaxBytes:
		return nil, httpx.ErrPayloadTooLarge(fmt.Sprintf("file exceeds the %d MB limit", voicefile.MaxBytes>>20))
	case len(raw) == 0:
		return nil, httpx.ErrInvalidInput("file is empty")
	}
	return raw, nil
}
