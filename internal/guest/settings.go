package guest

import (
	"context"
	"fmt"

	"github.com/mnema-xyz/talk/v4/internal/db"
	"github.com/mnema-xyz/talk/v4/internal/httpx"
)

// Who may make guest links, besides holding what the channel asks.
const (
	whoCreateInvites = "create_invites"
	whoManageInvites = "manage_invites"
)

// Settings are the community's settings for guest links.
type Settings struct {
	// Enabled: guest links work at all. Switched off, all guests are out at once.
	Enabled bool `json:"enabled"`
	// Who may make links: holders of Create invites (and of Manage invites),
	// or only holders of Manage invites.
	Who string `json:"who" enums:"create_invites,manage_invites"`
}

func (s Settings) validate() error {
	if s.Who != whoCreateInvites && s.Who != whoManageInvites {
		return httpx.ErrInvalidInput("who must be create_invites or manage_invites")
	}
	return nil
}

func loadSettings(ctx context.Context, q db.Querier) (Settings, error) {
	var s Settings
	if err := q.QueryRow(ctx, `SELECT guest_links_enabled, guest_links_who FROM instance_settings`).Scan(&s.Enabled, &s.Who); err != nil {
		return Settings{}, fmt.Errorf("read the settings for guests: %w", err)
	}
	return s, nil
}

func saveSettings(ctx context.Context, q db.Querier, s Settings) error {
	if err := s.validate(); err != nil {
		return err
	}
	if _, err := q.Exec(ctx, `UPDATE instance_settings SET guest_links_enabled = $1, guest_links_who = $2, updated_at = NOW()`, s.Enabled, s.Who); err != nil {
		return fmt.Errorf("save the settings for guests: %w", err)
	}
	return nil
}
