package round

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/mnema-xyz/talk/v4/internal/chat/core"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
	"github.com/mnema-xyz/talk/v4/internal/perm"
	"github.com/mnema-xyz/talk/v4/internal/slash"
)

// DefaultNeeded is how many more people /whosin asks for when it is not told.
const DefaultNeeded = 3

// startChoices are the starts /whosin offers. They are counted from now: the
// server does not know the member's time zone, so it takes no clock time. The
// web app opens its own form for the command, which does.
var startChoices = []struct {
	name  string
	ahead time.Duration
}{
	{"now", 0},
	{"30m", 30 * time.Minute},
	{"1h", time.Hour},
	{"2h", 2 * time.Hour},
	{"3h", 3 * time.Hour},
	{"6h", 6 * time.Hour},
	{"24h", 24 * time.Hour},
}

// Command is /whosin, the built-in command that asks a round:
// /whosin text: ... [start: 1h] [needed: 3] [talk: Lounge].
type Command struct {
	Service *Service
}

var _ slash.Builtin = Command{}

// Definition describes /whosin for the menu.
func (Command) Definition() slash.Definition {
	starts := make([]string, len(startChoices))
	for i, c := range startChoices {
		starts[i] = c.name
	}
	return slash.Definition{
		Name:        "whosin",
		Description: "Ask who’s in",
		Options: []slash.Option{
			{Name: "text", Description: "What’s the plan?", Type: slash.OptionString, Required: true},
			{Name: "start", Description: "When it starts", Type: slash.OptionString, Choices: starts},
			{Name: "needed", Description: "How many more people you need", Type: slash.OptionInteger},
			{Name: "talk", Description: "The Talk it happens in", Type: slash.OptionChannel},
		},
	}
}

// Available: everyone who may send in the channel may ask, while
// messages.rounds is on. A conversation and its call take no round.
func (Command) Available(snap *perm.Snapshot, _ perm.Subject, channel uuid.UUID) bool {
	return core.RoundsOn() && !snap.IsPrivate(channel)
}

// Run asks the round. Create checks the place, the limits and the Talk.
func (c Command) Run(ctx context.Context, call slash.Call) (slash.Result, error) {
	in := Input{Start: time.Now().Add(startAfter(call.Options["start"])), Needed: DefaultNeeded}
	in.Text, _ = call.Options["text"].(string)
	if n, given := call.Options["needed"].(int64); given {
		// Clamped to one past the bounds, so that no size of int makes it valid.
		in.Needed = int(min(max(n, 0), MaxNeeded+1))
	}
	if talk, given := call.Options["talk"].(uuid.UUID); given {
		in.TalkID = &talk
	}
	msg, err := c.Service.Create(ctx, call.User, call.Channel, in)
	if err != nil {
		return slash.Result{}, asCommandError(err)
	}
	return slash.Result{MessageID: &msg.ID}, nil
}

// asCommandError keeps 409 out of a command's answer: a page from before rounds
// reads that as "the bot is not connected". The sentence stays.
func asCommandError(err error) error {
	var api *httpx.APIError
	if errors.As(err, &api) && api.Status == http.StatusConflict {
		return httpx.ErrInvalidInput(api.Message)
	}
	return err
}

// startAfter is how long from now a choice of the start option is; the
// framework has refused any other value.
func startAfter(choice any) time.Duration {
	for _, c := range startChoices {
		if c.name == choice {
			return c.ahead
		}
	}
	return 0
}
