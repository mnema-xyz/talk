-- Guests: people who come in through a short link, without an account. This
-- file only prepares the data; no route creates a guest yet.
--
-- users.is_guest marks a row of users as a guest. It has no password anybody
--   knows and no e-mail, and it is never a bot or the Owner. A guest's id ends
--   with ffffffffffff, so "is or was a guest" is known from the id alone; who
--   becomes a member keeps the id. The mark stands at the END because the
--   erasure names a deleted account after the first six bytes of its id.
-- users.taken_in_by is the member who took a former guest in.
-- guest_links: the links. What a guest may see hangs on the link alone, so a
--   guest without one is nowhere. hidden: made for a channel that @everyone
--   does not see; it always asks.
-- guests: one visit. signup_by is the member who allowed this guest to become
--   a member, until it is used or taken back. net_tag is a keyed hash of the
--   network address, for the limits per address. address is the address itself,
--   shown only to the Owner and set to NULL some days after the visit.
-- instance_settings: the community's switch, who may make links, and until
--   when links are paused. All times are computed by the database, never by
--   the server's clock.
--
-- Every new column has a constant default: no table is rewritten, and messages
-- is only locked for the moment the reference to it is added. The check on
-- users reads each account once: 0.1 s in all with 100,000 accounts and a
-- million messages.
ALTER TABLE users
    ADD COLUMN is_guest BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN taken_in_by UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD CONSTRAINT users_guest_is_plain CHECK (NOT is_guest OR (
        NOT is_bot AND role = 'user' AND taken_in_by IS NULL AND email IS NULL
        AND password_hash LIKE '!%' AND id::text LIKE '%-ffffffffffff'));
CREATE INDEX users_taken_in_by_idx ON users (taken_in_by) WHERE taken_in_by IS NOT NULL;

CREATE TABLE guest_links (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code       TEXT NOT NULL UNIQUE CHECK (code ~ '^[A-HJKMNP-Za-hjkmnp-z2-9]{8}$'),
    scope      TEXT NOT NULL CHECK (scope IN ('talk', 'chat', 'post')),
    channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    post_id    UUID REFERENCES messages(id) ON DELETE CASCADE,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    max_guests SMALLINT NOT NULL CHECK (max_guests BETWEEN 1 AND 10),
    ask        BOOLEAN NOT NULL DEFAULT FALSE,
    hidden     BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    closed_at  TIMESTAMPTZ,
    CHECK ((scope = 'post') = (post_id IS NOT NULL)),
    CHECK (ask OR NOT hidden),
    CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '24 hours')
);
CREATE INDEX guest_links_channel_idx ON guest_links (channel_id);
CREATE INDEX guest_links_post_idx ON guest_links (post_id) WHERE post_id IS NOT NULL;
CREATE INDEX guest_links_creator_idx ON guest_links (created_by, created_at);

CREATE TABLE guests (
    user_id         UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    link_id         UUID REFERENCES guest_links(id) ON DELETE SET NULL,
    entered_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    signup_asked_at TIMESTAMPTZ,
    signup_by       UUID REFERENCES users(id) ON DELETE SET NULL,
    ended_at        TIMESTAMPTZ,
    net_tag         BYTEA,
    address         INET
);
CREATE INDEX guests_link_idx ON guests (link_id);
CREATE INDEX guests_ended_idx ON guests (ended_at) WHERE ended_at IS NOT NULL;
CREATE INDEX guests_address_idx ON guests (ended_at) WHERE address IS NOT NULL;

ALTER TABLE instance_settings
    ADD COLUMN guest_links_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN guest_links_who TEXT NOT NULL DEFAULT 'create_invites' CHECK (guest_links_who IN ('create_invites', 'manage_invites')),
    ADD COLUMN guest_pause_until TIMESTAMPTZ;

-- Nothing new may name an erased account (0103 asks every new foreign key to
-- users for this trigger).
DROP TRIGGER erased_person_guard ON users;
CREATE TRIGGER erased_person_guard BEFORE INSERT OR UPDATE OF banned_by, timeout_by, taken_in_by ON users
    FOR EACH ROW EXECUTE FUNCTION erased_person_guard('banned_by:refuse', 'timeout_by:refuse', 'taken_in_by:refuse');
CREATE TRIGGER erased_person_guard BEFORE INSERT OR UPDATE OF created_by ON guest_links
    FOR EACH ROW EXECUTE FUNCTION erased_person_guard('created_by:refuse');
CREATE TRIGGER erased_person_guard BEFORE INSERT OR UPDATE OF user_id, signup_by ON guests
    FOR EACH ROW EXECUTE FUNCTION erased_person_guard('user_id:refuse', 'signup_by:refuse');
