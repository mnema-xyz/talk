package server

import (
	"github.com/mnema-xyz/talk/v4/internal/poll"
	"github.com/mnema-xyz/talk/v4/internal/round"
	"github.com/mnema-xyz/talk/v4/internal/slash"
	"github.com/mnema-xyz/talk/v4/internal/slashcmd"
)

// builtinCommands is the server's own slash commands, in menu order. Adding a
// command means implementing slash.Builtin and listing it here.
func (c *components) builtinCommands() *slash.Registry {
	reg := slash.NewRegistry()
	list := append([]slash.Builtin{poll.Command{Service: c.pollSvc}, round.Command{Service: c.rounds}}, slashcmd.Commands(slashcmd.Services{
		DB: c.d.DB, Perms: c.permSvc, Events: c.pub, Posts: c.chatH.Posts(), Members: c.members, Chat: c.chatH, Audit: c.auditLog,
	})...)
	for _, b := range list {
		if err := reg.Add(b); err != nil {
			panic(err) // a malformed built-in definition is a programming error
		}
	}
	return reg
}
