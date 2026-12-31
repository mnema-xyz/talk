package media

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/chat/messages"
	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/voicefile"
)

const (
	voiceFilename = "voice.mp4"
	voiceMIME     = "audio/mp4"
)

// VoiceBodyLimit is the transport ceiling of a voice upload: the recording
// cap plus room for the form fields.
func VoiceBodyLimit() int64 { return voicefile.MaxBytes + 1<<20 }

// voiceRecheck runs after the file is in memory, so a right lost while the
// client was sending is refused before a repack place is taken.
var voiceRecheck = messages.UploadContext

// SetVoiceRecheckForTests replaces the check that runs after the file is read.
func SetVoiceRecheckForTests(fn func(*perm.Service, *http.Request, uuid.UUID) (context.Context, error)) func() {
	if !testing.Testing() {
		panic("media: SetVoiceRecheckForTests outside a test")
	}
	old := voiceRecheck
	voiceRecheck = fn
	return func() { voiceRecheck = old }
}

// MountVoice registers POST /channels/{channelID}/voice-messages. The caller
// mounts it behind the member session.
func (h *Handler) MountVoice(r chi.Router) {
	r.With(h.requireStore).Post("/channels/{channelID}/voice-messages", httpx.Handle(h.postVoiceMessage))
}

// postVoiceMessage handles POST /api/channels/{channelID}/voice-messages.
//
// @Summary Post a voice message
// @Description multipart/form-data. Creates a message that carries one recording and no text, and broadcasts message_create. The recording is Opus in WebM, at most 5 minutes and 4 MB (and the member's own upload limit); the server writes it anew as MP4 and stores only that. Needs Send messages and Attach files. Slow mode, waiting times, automod and the storage quota apply as to any upload. Not in a forum channel without a post to reply in. Feature messages.voice.
// @ID postVoiceMessage
// @Tags Media
// @Accept mpfd
// @Produce json
// @Security cookieAuth
// @Param channelID path string true "Channel ID." Format(uuid)
// @Param file formData file true "The recording."
// @Param peaks formData string true "64 bytes of loudness, base64."
// @Param parent_id formData string false "Thread root message ID (reply in a thread)." Format(uuid)
// @Param reply_to_id formData string false "Quoted message ID." Format(uuid)
// @Param lifetime_seconds formData integer false "The message's lifetime, as for an upload." minimum(60) maximum(2592000)
// @Param nonce query string false "A UUID the client makes for this send. A send with the same nonce again answers with the message it stored the first time (200), so a lost answer posts nothing twice: the answer comes before the permission to send, the quota, slow mode and a timeout are asked, and before the recording is read." Format(uuid)
// @Success 201 {object} core.Message "Created message."
// @Success 200 {object} core.Message "The message this nonce stored before."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): no file, an empty one, text beside it, peaks that are not 64 bytes, too long a recording or bad IDs, the nonce included."
// @Failure 401 {object} httpx.ErrorResponse "No valid session (UNAUTHORIZED): missing, expired or revoked cookie, or the account was disabled."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: missing the Send messages or Attach files permission in the channel, or cross-origin request rejected. RULES_NOT_ACCEPTED: the member has not accepted the community rules yet."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: no such channel, or it is hidden from the caller."
// @Failure 410 {object} httpx.ErrorResponse "MESSAGE_DELETED: the message this nonce stored is deleted."
// @Failure 413 {object} httpx.ErrorResponse "PAYLOAD_TOO_LARGE: the recording or the body exceeds the limit."
// @Failure 415 {object} httpx.ErrorResponse "UNSUPPORTED_MEDIA_TYPE: not a voice recording."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Failure 503 {object} httpx.ErrorResponse "UNAVAILABLE: no file storage or a full one, or the server is busy with other recordings."
// @Router /api/channels/{channelID}/voice-messages [post]
func (h *Handler) postVoiceMessage(w http.ResponseWriter, r *http.Request) error {
	chID, err := httpx.PathUUID(r, "channelID")
	if err != nil {
		return err
	}
	// The client's id of this send stands in the address, not in the form: it
	// is needed before the body is read.
	nonce, err := queryUUID(r, "nonce")
	if err != nil {
		return err
	}
	// Before every other check: a repeat of a stored message is no new upload.
	if replayed, err := h.replayVoice(w, r, chID, nonce); replayed || err != nil {
		return err
	}
	if err := h.voiceAllowed(r, chID); err != nil {
		return err
	}
	return h.receiveVoice(w, r, chID, nonce)
}

func (h *Handler) receiveVoice(w http.ResponseWriter, r *http.Request, chID uuid.UUID, nonce *uuid.UUID) error {
	user := auth.UserFrom(r.Context())
	release, err := h.ReserveUpload(r.Context(), user.ID, AnnouncedSize(r, VoiceBodyLimit()))
	if err != nil {
		return err
	}
	defer release()
	raw, peaks, fields, err := readVoiceForm(r)
	if err != nil {
		return err
	}
	if limit, err := h.memberLimit(r.Context(), user.Subject()); err != nil {
		return err
	} else if int64(len(raw)) > limit {
		return httpx.ErrPayloadTooLarge(fmt.Sprintf("file exceeds the %d MB limit", limit>>20))
	}
	ctx, err := voiceRecheck(h.Perms, r, chID)
	if err != nil {
		return err
	}
	target, err := h.validateTarget(ctx, chID, fields)
	if err != nil {
		return err
	}
	target.content, target.nonce = "", nonce
	mp4, ms, err := repackVoice(ctx, raw)
	if err != nil {
		return err
	}
	return h.finishVoice(w, r.WithContext(ctx), chID, user, target, mp4, ms, peaks)
}

// voiceAllowed is the send check before the body is read. A member who may
// not attach a file is refused here, even when the body is empty.
func (h *Handler) voiceAllowed(r *http.Request, chID uuid.UUID) error {
	ctx, err := messages.UploadContext(h.Perms, r, chID)
	if err != nil {
		return err
	}
	_, err = messages.ChannelForMessages(ctx, h.DB, chID)
	return err
}

func repackVoice(ctx context.Context, raw []byte) ([]byte, int, error) {
	mp4, err := repackHeld(ctx, raw)
	if err != nil {
		return nil, 0, err
	}
	ms, err := voiceDurationMS(mp4)
	if err != nil {
		return nil, 0, httpx.ErrUnsupportedMediaType("not a voice recording")
	}
	return mp4, ms, nil
}

func (h *Handler) finishVoice(w http.ResponseWriter, r *http.Request, chID uuid.UUID, user *auth.User, target *uploadTarget, mp4 []byte, ms int, peaks []byte) error {
	ctx := r.Context()
	id := uuid.New()
	key := voiceStorageKey(id)
	if err := h.Store.Upload(ctx, key, bytes.NewReader(mp4), voiceMIME, int64(len(mp4))); err != nil {
		return fmt.Errorf("store voice: %w", err)
	}
	in := &storedUpload{id: id, key: key, filename: voiceFilename, mime: voiceMIME, size: int64(len(mp4)), uploader: user.ID}
	msg, err := h.insertVoice(ctx, chID, user, in, target, ms, peaks)
	if messages.IsNonceConflict(err) {
		// The same send came twice at once and the other one was stored.
		_, err = h.replayVoice(w, r, chID, target.nonce)
		return err
	}
	if err != nil {
		return err
	}
	messages.PublishStored(w, r, h.DB, h.Events, msg)
	return nil
}

// replayVoice answers a send whose nonce was used before with the message it
// stored: the page sends a recording again when the first answer was lost,
// and it must not be posted twice.
func (h *Handler) replayVoice(w http.ResponseWriter, r *http.Request, chID uuid.UUID, nonce *uuid.UUID) (bool, error) {
	if nonce == nil {
		return false, nil
	}
	posts := messages.Service{DB: h.DB, Perms: h.Perms}
	posted, err := posts.Replay(r.Context(), messages.MemberActor(auth.UserFrom(r.Context())), chID, *nonce)
	if posted == nil && err == nil {
		return false, nil
	}
	// The recording comes along again, also when the answer is that its message
	// was deleted since. Unread, the connection could break before the page has
	// the answer; the route's limit bounds what is read.
	_, _ = io.Copy(io.Discard, r.Body)
	if err != nil {
		return false, err
	}
	messages.WritePosted(w, posted)
	return true, nil
}

// queryUUID is the id a request names in its address, nil without one.
func queryUUID(r *http.Request, name string) (*uuid.UUID, error) {
	raw := r.URL.Query().Get(name)
	if raw == "" {
		return nil, nil
	}
	id, err := uuid.Parse(raw)
	if err != nil {
		return nil, httpx.ErrInvalidInput("invalid " + name)
	}
	return &id, nil
}

func voiceStorageKey(id uuid.UUID) string {
	now := time.Now().UTC()
	return fmt.Sprintf("uploads/%04d/%02d/%s.mp4", now.Year(), int(now.Month()), id.String())
}

func (h *Handler) insertVoice(ctx context.Context, chID uuid.UUID, user *auth.User, in *storedUpload, target *uploadTarget, ms int, peaks []byte) (*core.Message, error) {
	nm := messages.NewMessage{
		ChannelID: chID, UserID: user.ID, Content: target.content, ParentID: target.parentID,
		ReplyToID: target.replyToID, HasAttachment: true, LifetimeSeconds: target.lifetime, Nonce: target.nonce,
	}
	msg, err := messages.InsertStoredMessage(ctx, h.DB, h.Online, nm, func(tx pgx.Tx, msgID uuid.UUID) error {
		if _, err := tx.Exec(ctx, `
			INSERT INTO media (id, uploader_id, channel_id, message_id, s3_bucket, s3_key, original_filename, mime_type, size_bytes, voice_ms, voice_peaks)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
			in.id, user.ID, chID, msgID, h.Bucket, in.key, in.filename, in.mime, in.size, ms, peaks); err != nil {
			return err
		}
		return RecordUploadUsage(ctx, tx, user.ID, in.size)
	})
	if err != nil {
		if !errors.Is(err, db.ErrNotDurable) {
			h.drop(ctx, in)
		}
		return nil, fmt.Errorf("record voice: %w", err)
	}
	return msg, nil
}

// SeenFile is a voice message the caller of a request may see.
type SeenFile struct{ UploaderID uuid.UUID }

// SeenVoice finds the voice message id for a member who may load it: the same
// rule as for the file itself. Everything else does not exist.
func (h *Handler) SeenVoice(r *http.Request, id uuid.UUID) (SeenFile, error) {
	m, err := h.lookupServed(r, id)
	if err != nil {
		return SeenFile{}, err
	}
	var voice bool
	if err := h.DB.QueryRow(r.Context(), `SELECT voice_ms IS NOT NULL FROM media WHERE id = $1`, id).Scan(&voice); err != nil {
		return SeenFile{}, err
	}
	// A file of no channel or no message is nobody's to see here.
	if !voice || m.channelID == nil || m.messageID == nil {
		return SeenFile{}, httpx.ErrNotFound("media not found")
	}
	return SeenFile{UploaderID: m.uploaderID}, nil
}
