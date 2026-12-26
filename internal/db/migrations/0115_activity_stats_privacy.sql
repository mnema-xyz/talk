-- Who may see a member's activity totals: the time in Talks
-- (users.public_voice_seconds) and the number of messages (users.message_count).
--
--  * instance_settings.activity_stats_enabled: the community's switch. Off:
--    the server sends nobody's totals to anybody.
--  * users.activity_hidden: the member's own switch. On: only the member gets
--    their totals, whatever the community's switch says about the others.
--
-- Both start where the server was before: on for the community, not hidden.
-- The totals themselves are kept and go on counting. Each column has a
-- constant default, so PostgreSQL adds it without rewriting the table.
ALTER TABLE instance_settings
    ADD COLUMN activity_stats_enabled BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE users
    ADD COLUMN activity_hidden BOOLEAN NOT NULL DEFAULT FALSE;

-- What the server itself tells a member ("system notices"). They are not
-- messages: no row of channels, messages or dm_members, so nobody but the
-- server can write one and the rule that only its members read a conversation
-- stays as it is. The one kind so far says that the Owner looked at the
-- activity totals the member hides.
--  * actor_name: the Owner's username, not the display name, which is free
--    text. actor_id is there so that the erasure of that account can clear the
--    name.
--  * count, last_at: looks within ten minutes share a notice that says how
--    many they were and when the last one was.
CREATE TABLE system_notices (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('activity_viewed')),
    actor_id   UUID REFERENCES users(id) ON DELETE SET NULL,
    actor_name TEXT NOT NULL,
    count      INT NOT NULL DEFAULT 1 CHECK (count > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    read_at    TIMESTAMPTZ
);
CREATE INDEX system_notices_user_idx ON system_notices (user_id, last_at DESC);
CREATE INDEX system_notices_actor_idx ON system_notices (actor_id) WHERE actor_id IS NOT NULL;
-- No notice may name an erased account (0103 asks every new foreign key to
-- users for this trigger).
CREATE TRIGGER erased_person_guard BEFORE INSERT OR UPDATE OF user_id, actor_id ON system_notices
    FOR EACH ROW EXECUTE FUNCTION erased_person_guard('user_id:refuse', 'actor_id:refuse');
