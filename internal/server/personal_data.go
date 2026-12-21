package server

import (
	"github.com/mnema-xyz/talk/v3/internal/bot"
	"github.com/mnema-xyz/talk/v3/internal/chat/account"
	"github.com/mnema-xyz/talk/v3/internal/communityevents/accountdata"
	"github.com/mnema-xyz/talk/v3/internal/discordimport"
	"github.com/mnema-xyz/talk/v3/internal/emoji"
	"github.com/mnema-xyz/talk/v3/internal/later"
	"github.com/mnema-xyz/talk/v3/internal/push"
	"github.com/mnema-xyz/talk/v3/internal/userdata"
	"github.com/mnema-xyz/talk/v3/internal/webhook"
	"github.com/mnema-xyz/talk/v3/internal/wiki"
)

// wirePersonalData registers each domain's export files and erasure statements
// on the account handler. Auth does not import those domains.
func (c *components) wirePersonalData() {
	r := &userdata.Registry{}
	account.RegisterAccountData(r)
	later.RegisterAccountData(r)
	accountdata.Register(r)
	push.RegisterAccountData(r)
	wiki.RegisterAccountData(r)
	bot.RegisterAccountData(r)
	discordimport.RegisterAccountData(r)
	emoji.RegisterAccountData(r)
	webhook.RegisterAccountData(r)
	c.account.SetPersonalData(r)
}
