package perm

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/mnema-xyz/talk/v4/internal/db"
)

// clock is the time source of timeout checks (replaced by tests).
var clock = time.Now

func newSnapshot(now time.Time) *Snapshot {
	return &Snapshot{
		loaded:       now,
		everyone:     DefaultEveryone,
		roles:        map[uuid.UUID]Role{},
		userRoles:    map[uuid.UUID][]uuid.UUID{},
		owners:       map[uuid.UUID]bool{},
		bots:         map[uuid.UUID]bool{},
		botsAll:      map[uuid.UUID]bool{},
		botNames:     map[uuid.UUID]string{},
		channelCat:   map[uuid.UUID]uuid.UUID{},
		channelNames: map[uuid.UUID]string{},
		stages:       map[uuid.UUID]bool{},
		dms:          map[uuid.UUID]map[uuid.UUID]bool{},
		dmTalks:      map[uuid.UUID]uuid.UUID{},
		dmEnabled:    true,
		categories:   map[uuid.UUID]bool{},
		channelOv:    map[uuid.UUID]*scope{},
		categoryOv:   map[uuid.UUID]*scope{},
		timeouts:     map[uuid.UUID]Timeout{},

		rulesAccepted: map[uuid.UUID]int{},
		joined:        map[uuid.UUID]time.Time{},

		guests:       map[uuid.UUID]GuestVisit{},
		formerGuests: map[uuid.UUID]bool{},
		linkKinds:    map[uuid.UUID]GuestKind{},
		guestsOpen:   guestsOpen(),
		inactive:     map[uuid.UUID]bool{},

		stripImageMetadata: true,
		activityStats:      true,
	}
}

// loadSnapshot reads the whole permission state in one consistent view.
func loadSnapshot(ctx context.Context, p *db.Pool, now time.Time) (*Snapshot, error) {
	s := newSnapshot(now)
	err := pgx.BeginTxFunc(ctx, p, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		return s.read(ctx, tx)
	})
	if err != nil {
		return nil, fmt.Errorf("load permissions: %w", err)
	}
	return s, nil
}

// reader runs the queries of one snapshot load; after the first failure it
// does nothing more and keeps that error.
type reader struct {
	ctx context.Context
	q   db.Querier
	err error
}

// load runs sql and collects its rows with scan.
func load[T any](r *reader, sql string, scan pgx.RowToFunc[T]) []T {
	if r.err != nil {
		return nil
	}
	rows, err := r.q.Query(r.ctx, sql)
	if err != nil {
		r.err = err
		return nil
	}
	out, err := pgx.CollectRows(rows, scan)
	r.err = err
	return out
}

type roleRow struct {
	ID             uuid.UUID
	Name           string
	Color          int
	Position       int
	Permissions    int64
	Hoist          bool
	Mentionable    bool
	Everyone       bool
	Managed        bool
	MaxUploadMB    *int
	BotUserID      *uuid.UUID
	SelfAssignable bool
	Description    string
}

type userRoleRow struct{ UserID, RoleID uuid.UUID }

type timeoutRow struct {
	ID     uuid.UUID
	Until  time.Time
	Reason string
}

type settingsRow struct {
	MaxUploadMB    *int
	RulesVersion   int
	DirectMessages bool
	AgeWrite       int
	AgeReact       int
	AgeSpeak       int
	StripMetadata  bool
	ActivityStats  bool
	GuestLinks     bool
	GuestLinksWho  string
}

type joinedRow struct {
	ID     uuid.UUID
	Joined time.Time
}

type acceptedRow struct {
	ID      uuid.UUID
	Version int
}

type channelRow struct {
	ID       uuid.UUID
	Category *uuid.UUID
	Stage    bool
	Name     string
	Kind     *GuestKind
}

type botRow struct {
	UserID uuid.UUID
	Name   string
}

type overwriteRow struct {
	Channel, Category, Role, User *uuid.UUID
	Allow, Deny                   int64
}

func (s *Snapshot) read(ctx context.Context, q db.Querier) error {
	r := &reader{ctx: ctx, q: q}
	roles := load(r, `SELECT id, name, color, position, permissions, hoist, mentionable, is_everyone, managed, max_upload_mb, bot_user_id, self_assignable, description FROM roles`, pgx.RowToStructByPos[roleRow])
	assigned := load(r, `SELECT user_id, role_id FROM user_roles`, pgx.RowToStructByPos[userRoleRow])
	owners := load(r, `SELECT id FROM users WHERE role = 'admin'`, pgx.RowTo[uuid.UUID])
	settings := load(r, `SELECT max_upload_mb, CASE WHEN rules_text <> '' THEN rules_version ELSE 0 END, direct_messages_enabled, min_age_write_minutes, min_age_react_minutes, min_age_speak_minutes, strip_image_metadata, activity_stats_enabled, guest_links_enabled, guest_links_who FROM instance_settings`, pgx.RowToStructByPos[settingsRow])
	timeouts := load(r, `SELECT id, timeout_until, timeout_reason FROM users WHERE timeout_until > NOW()`, pgx.RowToStructByPos[timeoutRow])
	accepted := load(r, `SELECT id, rules_accepted_version FROM users WHERE rules_accepted_version > 0`, pgx.RowToStructByPos[acceptedRow])
	// Only while a minimum age is set: when each member joined.
	joined := load(r, `SELECT id, created_at FROM users WHERE deleted_at IS NULL AND (SELECT GREATEST(min_age_write_minutes, min_age_react_minutes, min_age_speak_minutes) FROM instance_settings) > 0`, pgx.RowToStructByPos[joinedRow])
	bots := load(r, `SELECT user_id, name FROM bots`, pgx.RowToStructByPos[botRow])
	botsAll := load(r, `SELECT user_id FROM bots WHERE access_all`, pgx.RowTo[uuid.UUID])
	cats := load(r, `SELECT id FROM categories`, pgx.RowTo[uuid.UUID])
	chans := load(r, `SELECT id, category_id, is_stage, name, CASE WHEN type = 'text' THEN 'chat' WHEN type = 'forum' THEN 'post' WHEN type = 'voice' AND NOT is_lobby THEN 'talk' END FROM channels WHERE type <> 'dm'`, pgx.RowToStructByPos[channelRow])
	dmTalks := load(r, `SELECT id, dm_id FROM channels WHERE dm_id IS NOT NULL`, pgx.RowToStructByPos[dmTalkRow])
	dmRows := load(r, `SELECT channel_id, user_id FROM dm_members`, pgx.RowToStructByPos[dmMemberRow])
	ows := load(r, `SELECT channel_id, category_id, role_id, user_id, allow, deny FROM permission_overwrites`, pgx.RowToStructByPos[overwriteRow])
	guests := load(r, guestsSQL, pgx.RowToStructByPos[guestRow])
	formerGuests := load(r, `SELECT id FROM users WHERE NOT is_guest AND id::text LIKE '%-ffffffffffff'`, pgx.RowTo[uuid.UUID])
	inactive := load(r, inactiveCreatorsSQL, pgx.RowTo[uuid.UUID])
	if r.err != nil {
		return r.err
	}
	for _, id := range inactive {
		s.inactive[id] = true
	}

	s.addRoles(roles)
	s.addAssignments(assigned)
	dmOn := true
	if len(settings) > 0 {
		s.globalUploadMB = settings[0].MaxUploadMB
		s.rulesVersion = settings[0].RulesVersion
		dmOn = settings[0].DirectMessages
		s.stripImageMetadata = settings[0].StripMetadata
		s.activityStats = settings[0].ActivityStats
		s.guestLinksOff = !settings[0].GuestLinks
		s.guestLinksManagersOnly = settings[0].GuestLinksWho == "manage_invites"
		s.newMember = NewMemberRules{
			Write: time.Duration(settings[0].AgeWrite) * time.Minute, React: time.Duration(settings[0].AgeReact) * time.Minute, Speak: time.Duration(settings[0].AgeSpeak) * time.Minute,
		}
	}
	for _, j := range joined {
		s.joined[j.ID] = j.Joined
	}
	s.addEntities(owners, bots, cats, timeouts)
	for _, id := range botsAll {
		s.botsAll[id] = true
	}
	for _, a := range accepted {
		s.rulesAccepted[a.ID] = a.Version
	}
	s.addChannels(chans)
	s.addDMs(dmRows, dmOn)
	for _, t := range dmTalks {
		s.dmTalks[t.Talk] = t.DM
	}
	s.addOverwrites(ows)
	s.addGuests(guests, formerGuests)
	return nil
}

func (s *Snapshot) addEntities(owners []uuid.UUID, bots []botRow, cats []uuid.UUID, timeouts []timeoutRow) {
	for _, id := range owners {
		s.owners[id] = true
	}
	for _, t := range timeouts {
		s.timeouts[t.ID] = Timeout{Until: t.Until, Reason: t.Reason}
	}
	for _, b := range bots {
		s.bots[b.UserID] = true
		s.botNames[b.UserID] = b.Name
	}
	for _, id := range cats {
		s.categories[id] = true
	}
}

// guestsSQL reads the visits that count: neither the visit nor the link ended,
// and the guest is not disabled, banned or erased (auth.InactiveSQL, which this
// package cannot import). inactiveCreatorsSQL is the same for who made the links.
const guestsSQL = `SELECT g.user_id, g.entered_at, l.id, l.scope, l.channel_id, l.post_id, l.hidden, l.created_by
	FROM guests g JOIN guest_links l ON l.id = g.link_id
	JOIN users u ON u.id = g.user_id AND u.is_guest
	WHERE g.ended_at IS NULL AND l.closed_at IS NULL
	AND u.disabled_at IS NULL AND u.deleted_at IS NULL AND (u.banned_at IS NULL OR u.banned_until <= NOW())`

const inactiveCreatorsSQL = `SELECT DISTINCT c.id FROM guest_links l JOIN users c ON c.id = l.created_by AND NOT c.is_guest
	WHERE l.closed_at IS NULL AND (c.disabled_at IS NOT NULL OR c.deleted_at IS NOT NULL
	OR (c.banned_at IS NOT NULL AND (c.banned_until IS NULL OR c.banned_until > NOW())))`

type guestRow struct {
	User    uuid.UUID
	Entered time.Time
	Link    uuid.UUID
	Kind    GuestKind
	Channel uuid.UUID
	Post    *uuid.UUID
	Hidden  bool
	Creator uuid.UUID
}

func (s *Snapshot) addGuests(rows []guestRow, former []uuid.UUID) {
	for _, r := range rows {
		link := GuestLink{ID: r.Link, Kind: r.Kind, Channel: r.Channel, Hidden: r.Hidden, Creator: r.Creator}
		if r.Post != nil {
			link.Post = *r.Post
		}
		s.guests[r.User] = GuestVisit{Link: link, Since: r.Entered}
	}
	for _, id := range former {
		s.formerGuests[id] = true
	}
}

func (s *Snapshot) addChannels(rows []channelRow) {
	for _, c := range rows {
		s.channelCat[c.ID] = uuid.Nil
		if c.Category != nil {
			s.channelCat[c.ID] = *c.Category
		}
		if c.Stage {
			s.stages[c.ID] = true
		}
		s.channelNames[c.ID] = c.Name
		if c.Kind != nil {
			s.linkKinds[c.ID] = *c.Kind
		}
	}
}

func (s *Snapshot) addRoles(rows []roleRow) {
	for _, row := range rows {
		role := Role{ID: row.ID, Name: row.Name, Color: row.Color, Position: row.Position,
			Permissions: Set(row.Permissions), Hoist: row.Hoist, Mentionable: row.Mentionable, Everyone: row.Everyone, Managed: row.Managed, MaxUploadMB: row.MaxUploadMB, BotUserID: row.BotUserID,
			SelfAssignable: row.SelfAssignable, Description: row.Description}
		s.roles[role.ID] = role
		if role.Everyone {
			s.everyoneID, s.everyone = role.ID, role.Permissions
		}
	}
}

// addAssignments records who holds which role, each member's roles ordered
// highest first.
func (s *Snapshot) addAssignments(rows []userRoleRow) {
	for _, row := range rows {
		s.userRoles[row.UserID] = append(s.userRoles[row.UserID], row.RoleID)
	}
	for id, list := range s.userRoles {
		// Highest role first, so RoleIDs reads as the member's hierarchy.
		slices.SortFunc(list, func(a, b uuid.UUID) int { return s.roles[b].Position - s.roles[a].Position })
		s.userRoles[id] = list
	}
}

func (s *Snapshot) addOverwrites(rows []overwriteRow) {
	for _, o := range rows {
		target, id := s.channelOv, o.Channel
		if id == nil {
			target, id = s.categoryOv, o.Category
		}
		sc := target[*id]
		if sc == nil {
			sc = &scope{roles: map[uuid.UUID]overwrite{}, members: map[uuid.UUID]overwrite{}}
			target[*id] = sc
		}
		ow := overwrite{allow: Set(o.Allow), deny: Set(o.Deny)}
		if o.Role != nil {
			sc.roles[*o.Role] = ow
		} else {
			sc.members[*o.User] = ow
		}
	}
}
