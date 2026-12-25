package server

import (
	"github.com/mnema-xyz/talk/v4/internal/bot"
	"github.com/mnema-xyz/talk/v4/internal/chat/account"
	"github.com/mnema-xyz/talk/v4/internal/communityevents/accountdata"
	"github.com/mnema-xyz/talk/v4/internal/discordimport"
	"github.com/mnema-xyz/talk/v4/internal/emoji"
	"github.com/mnema-xyz/talk/v4/internal/later"
	"github.com/mnema-xyz/talk/v4/internal/push"
	"github.com/mnema-xyz/talk/v4/internal/round"
	"github.com/mnema-xyz/talk/v4/internal/sysnotice"
	"github.com/mnema-xyz/talk/v4/internal/talknotice"
	"github.com/mnema-xyz/talk/v4/internal/userdata"
	"github.com/mnema-xyz/talk/v4/internal/webhook"
	"github.com/mnema-xyz/talk/v4/internal/wiki"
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
	sysnotice.RegisterAccountData(r)
	talknotice.RegisterAccountData(r)
	round.RegisterAccountData(r)
	c.account.SetPersonalData(r)
}
