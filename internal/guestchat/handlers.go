package guestchat

import (
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/auth"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/chat/messages"
	"github.com/mnema-xyz/talk/v4/internal/guest"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
)

// Mount registers the routes behind the guests' door (guest.API.MountGuests).
// None names a place: it comes from the visit.
func (a *API) Mount(all chi.Router) {
	r := all.With(a.requireSeat)
	r.Get("/messages", httpx.Handle(a.listMessages))
	r.Post("/messages", httpx.Handle(a.postMessage))
	r.Put("/messages/{id}", httpx.Handle(a.editMessage))
	r.Delete("/messages/{id}", httpx.Handle(a.deleteMessage))
	r.Post("/messages/{id}/reactions", httpx.Handle(a.react))
	r.Get("/media/{id}", httpx.Handle(a.file))
	r.Get("/emoji/{id}", httpx.Handle(a.emojiImage))
}

// listMessages handles GET /api/guest/messages.
//
// @Summary Read the messages of my place
// @Description For guests only, in a Talk only while they are in it. In a Talk what was written since they took the seat they have, also one held after a short drop; in a chat since the guest came in; both without the threads; of a forum post everything. The oldest message first; without `before` the newest page. Names of people the guest does not see are written as "@member".
// @ID listGuestMessages
// @Tags Guests
// @Produce json
// @Param before query string false "Only messages before this one." Format(uuid)
// @Param limit query int false "At most this many (1 to 100, default 50)." minimum(1) maximum(100)
// @Success 200 {array} Message "Messages, oldest first."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: a guest of a Talk who is not in it."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the message in `before` does not exist or the guest does not see it, or guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/messages [get]
func (a *API) listMessages(w http.ResponseWriter, r *http.Request) error {
	limit := defaultPage
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil {
		limit = min(max(n, 1), maxPage)
	}
	var before *uuid.UUID
	if _, err := messages.QueryIDs(r, "a message id", map[string]**uuid.UUID{"before": &before}); err != nil {
		return err
	}
	v := guest.From(r.Context())
	msgs, err := a.list(r.Context(), v, before, limit)
	if err != nil {
		return err
	}
	out, err := a.Show(r.Context(), v, msgs)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

// PostRequest is the body of POST /api/guest/messages.
type PostRequest struct {
	Text string `json:"text" minLength:"1" maxLength:"4000"`
	// ReplyToID is a message the guest sees.
	ReplyToID *uuid.UUID `json:"reply_to_id" binding:"optional" format:"uuid" extensions:"x-nullable"`
	// Nonce is a random id of this send: the same one again returns the first
	// message instead of posting a second.
	Nonce *uuid.UUID `json:"nonce,omitempty" binding:"optional" format:"uuid"`
}

var errNoSeat = httpx.ErrForbidden("join the Talk to read and write in it")

// requireSeat has a guest of a Talk in it: whoever reads there stands in its
// list. What they see from here on is what was written since they took the seat.
func (a *API) requireSeat(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.fromSeat(guest.From(r.Context())) {
			httpx.WriteError(w, errNoSeat)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// mayWrite charges one message written or changed to the guest and the link.
func (a *API) mayWrite(w http.ResponseWriter, v *guest.Visitor) bool {
	ok, by, retry := httpx.TryChain(a.perGuest, v.ID.String(), a.perLink, v.Visit.Link.ID.String())
	if !ok {
		by.WriteRefused(w, retry)
	}
	return ok
}

// postMessage handles POST /api/guest/messages.
//
// @Summary Write a message
// @Description For guests only, at the place of their link, in a Talk only while they are in it; in a forum post it is an answer. Text only: no files, and names in it mention nobody. Automod and slow mode apply, slow mode for all guests of a link together. 20 messages a minute per guest, 60 per link.
// @ID postGuestMessage
// @Tags Guests
// @Accept json
// @Produce json
// @Param request body PostRequest true "Request body."
// @Success 200 {object} Message "The message an earlier request with this nonce created."
// @Success 201 {object} Message "The new message."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, an empty or too long text, an unknown message to answer, or a rule of the community."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: guests may not write here (now), a guest of a Talk is not in it, the post is locked, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many messages, or slow mode."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/messages [post]
func (a *API) postMessage(w http.ResponseWriter, r *http.Request) error {
	var req PostRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	ctx, v := r.Context(), guest.From(r.Context())
	if !a.mayWrite(w, v) {
		return nil
	}
	if req.ReplyToID != nil {
		if _, err := a.find(ctx, v, *req.ReplyToID); err != nil {
			return err
		}
	}
	link := v.Visit.Link
	cmd := messages.PostCommand{ChannelID: link.Channel, Content: req.Text, ReplyToID: req.ReplyToID, Nonce: req.Nonce, KeepReadMarker: true,
		InTx: func(tx pgx.Tx, _ uuid.UUID) error { return guest.StillHere(ctx, tx, v.ID) }}
	if link.Kind == perm.GuestPost {
		cmd.ParentID = &link.Post
	}
	posted, err := a.Messages.Posts.Post(ctx, messages.GuestActor(v.ID), cmd)
	if err != nil {
		return err
	}
	status := http.StatusCreated
	if posted.Replayed {
		status = http.StatusOK
	}
	return a.answer(w, r, status, posted.Message)
}

// answer writes one message as its author, the guest, gets it.
func (a *API) answer(w http.ResponseWriter, r *http.Request, status int, m *core.Message) error {
	if m == nil {
		return core.ErrMessageNotFound // deleted between two sends of one nonce
	}
	out, err := a.Show(r.Context(), guest.From(r.Context()), []core.Message{*m})
	if err != nil {
		return err
	}
	if len(out) == 0 {
		return core.ErrMessageNotFound
	}
	httpx.WriteJSON(w, status, out[0])
	return nil
}

// target is the message {id} of the path, if the guest sees it.
func (a *API) target(r *http.Request) (*guest.Visitor, *core.Message, error) {
	id, err := httpx.PathUUID(r, "id")
	if err != nil {
		return nil, nil, err
	}
	v := guest.From(r.Context())
	m, err := a.find(r.Context(), v, id)
	return v, m, err
}

// EditRequest is the body of PUT /api/guest/messages/{id}.
type EditRequest struct {
	Text string `json:"text" minLength:"1" maxLength:"4000"`
}

// editMessage handles PUT /api/guest/messages/{id}.
//
// @Summary Change my message
// @Description For guests only, and only their own messages. Automod applies; the limits are those of writing.
// @ID editGuestMessage
// @Tags Guests
// @Accept json
// @Produce json
// @Param id path string true "Resource ID." Format(uuid)
// @Param request body EditRequest true "Request body."
// @Success 200 {object} Message "The changed message."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, an empty or too long text, or a rule of the community."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: somebody else's message, guests may not write here (now), the post is locked, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the message does not exist or the guest does not see it, or guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many messages."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/messages/{id} [put]
func (a *API) editMessage(w http.ResponseWriter, r *http.Request) error {
	v, m, err := a.target(r)
	if err != nil {
		return err
	}
	var req EditRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if err := perm.CheckChannel(v.Rights, perm.SendMessages); err != nil {
		return err
	}
	if !a.mayWrite(w, v) {
		return nil
	}
	ctx := r.Context()
	changed, err := a.Messages.EditAsGuest(ctx, v.User(), m.ID, req.Text, a.stillHere(ctx, v))
	if err != nil {
		return err
	}
	return a.answer(w, r, http.StatusOK, changed)
}

// deleteMessage handles DELETE /api/guest/messages/{id}.
//
// @Summary Delete my message
// @Description For guests only, and only their own messages.
// @ID deleteGuestMessage
// @Tags Guests
// @Produce json
// @Param id path string true "Resource ID." Format(uuid)
// @Success 204 "Success, no content."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: somebody else's message, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the message does not exist or the guest does not see it, or guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/messages/{id} [delete]
func (a *API) deleteMessage(w http.ResponseWriter, r *http.Request) error {
	v, m, err := a.target(r)
	if err != nil {
		return err
	}
	author := v.User()
	if err := a.Messages.DeleteOwnMessage(auth.WithUser(r.Context(), author), author, m.ID); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// ReactRequest is the body of POST /api/guest/messages/{id}/reactions.
type ReactRequest struct {
	Emoji string `json:"emoji" maxLength:"64"`
}

// Reactions is the answer to a reaction: all of the message's.
type Reactions struct {
	MessageID uuid.UUID  `json:"message_id" format:"uuid"`
	Reactions []Reaction `json:"reactions"`
}

// react handles POST /api/guest/messages/{id}/reactions.
//
// @Summary Give or take back a reaction
// @Description For guests only: toggles the guest's reaction. All guests of a link share 10 reactions at once and one more every 5 seconds.
// @ID toggleGuestReaction
// @Tags Guests
// @Accept json
// @Produce json
// @Param id path string true "Resource ID." Format(uuid)
// @Param request body ReactRequest true "Request body."
// @Success 200 {object} Reactions "The reactions of the message now."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, or no emoji."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: guests may not react here (now), the post is locked, or cross-origin request rejected."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the message does not exist or the guest does not see it, or guest links are not available."
// @Failure 409 {object} httpx.ErrorResponse "CONFLICT: too many reactions on this message."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many reactions."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/messages/{id}/reactions [post]
func (a *API) react(w http.ResponseWriter, r *http.Request) error {
	v, m, err := a.target(r)
	if err != nil {
		return err
	}
	var req ReactRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if err := a.Door.MakeNoise(v.Visit.Link.ID); err != nil {
		return err
	}
	ctx := r.Context()
	all, err := a.Messages.ReactAsGuest(ctx, v.ID, m, req.Emoji, v.Rights.Has(perm.AddReactions), a.stillHere(ctx, v))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, Reactions{MessageID: m.ID, Reactions: reactionsFor(v.ID, all)})
	return nil
}

// file handles GET /api/guest/media/{id}.
//
// @Summary Load a file or a picture
// @Description For guests only: the files of messages the guest sees and the profile pictures of people they see. Everything else does not exist. What the guests of a link load is counted while it is sent, at most 2 GB in any hour.
// @ID getGuestMedia
// @Tags Guests
// @Produce octet-stream
// @Param id path string true "Resource ID." Format(uuid)
// @Success 200 {string} binary "The file."
// @Success 206 {string} binary "The requested range."
// @Success 304 "Not modified (If-None-Match)."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: a guest of a Talk who is not in it."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the file does not exist or the guest does not see it, or guest links are not available."
// @Failure 410 {object} httpx.ErrorResponse "NOT_FOUND: the file is missing from storage."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests, or too much loaded through this link."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Router /api/guest/media/{id} [get]
func (a *API) file(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.PathUUID(r, "id")
	if err != nil {
		return err
	}
	v := guest.From(r.Context())
	counted, err := a.Door.CountFiles(w, v.Visit.Link.ID)
	if err != nil {
		return err
	}
	return a.Media.ServeGuest(counted, r, id, a.maySee(v))
}

// emojiImage handles GET /api/guest/emoji/{id}.
//
// @Summary Load the image of a custom emoji
// @Description For guests only: the image of a custom emoji in a message or a reaction. There is no list of them. Counts like a file.
// @ID getGuestEmoji
// @Tags Guests
// @Produce png,gif
// @Param id path string true "Emoji ID." Format(uuid)
// @Success 200 {string} binary "Image."
// @Success 304 "Not modified (If-None-Match)."
// @Failure 400 {object} httpx.ErrorResponse "Invalid input (INVALID_INPUT): malformed JSON, unknown JSON fields, bad IDs or failed validation."
// @Failure 401 {object} httpx.ErrorResponse "UNAUTHORIZED: no visit is running."
// @Failure 403 {object} httpx.ErrorResponse "FORBIDDEN: a guest of a Talk who is not in it."
// @Failure 404 {object} httpx.ErrorResponse "NOT_FOUND: the emoji does not exist, or guest links are not available."
// @Failure 429 {object} httpx.ErrorResponse "RATE_LIMITED: too many requests, or too much loaded through this link."
// @Header 429 {integer} Retry-After "Seconds until the client may retry."
// @Failure 500 {object} httpx.ErrorResponse "INTERNAL_ERROR: sanitized server failure."
// @Failure 503 {object} httpx.ErrorResponse "UNAVAILABLE: a dependency (database, file storage) is not available."
// @Router /api/guest/emoji/{id} [get]
func (a *API) emojiImage(w http.ResponseWriter, r *http.Request) error {
	counted, err := a.Door.CountFiles(w, guest.From(r.Context()).Visit.Link.ID)
	if err != nil {
		return err
	}
	return a.Emoji.ServeImage(counted, r)
}
