-- "Who's in?" rounds (internal/round): a member asks who joins at a time,
-- others say yes. A round hangs on a message, like a poll. No route creates
-- one yet.
--
-- rounds.message_id: the card. NULL once the message was deleted, by whoever
--   or whatever: the round is then called off. channel_id: NULL once the
--   channel was deleted. Both keep the row, because the limits of the member
--   who asked are counted in this table: deleting gives nothing back.
-- needed: how many besides the asker make it enough.
-- off_at: the asker called it off. ready_at, reminded_at, ended_at: the three
--   pushes a round can send, each claimed once.
-- round_answers: who said yes. The asker has no row.
-- system_notices: a round that is enough, or called off, is also told by the
--   server; the notice holds the kind and the round, no text.
--
-- Two empty tables and, on system_notices, a column without a default and a
-- check that reads each notice once: no row is rewritten, and no other table
-- is locked for longer than a new reference to it takes to add.
CREATE TABLE rounds (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    message_id  UUID UNIQUE REFERENCES messages(id) ON DELETE SET NULL,
    channel_id  UUID REFERENCES channels(id) ON DELETE SET NULL,
    created_by  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    talk_id     UUID REFERENCES channels(id) ON DELETE SET NULL,
    needed      SMALLINT NOT NULL CHECK (needed BETWEEN 1 AND 50),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    start_time  TIMESTAMPTZ NOT NULL,
    off_at      TIMESTAMPTZ,
    ready_at    TIMESTAMPTZ,
    reminded_at TIMESTAMPTZ,
    ended_at    TIMESTAMPTZ
);
CREATE INDEX rounds_creator_idx ON rounds (created_by, created_at);
CREATE INDEX rounds_channel_idx ON rounds (channel_id);
CREATE INDEX rounds_talk_idx ON rounds (talk_id) WHERE talk_id IS NOT NULL;
CREATE INDEX rounds_start_idx ON rounds (start_time) WHERE ended_at IS NULL;

CREATE TABLE round_answers (
    round_id   UUID NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (round_id, user_id)
);
CREATE INDEX round_answers_user_idx ON round_answers (user_id);

ALTER TABLE system_notices
    ADD COLUMN round_id UUID REFERENCES rounds(id) ON DELETE CASCADE,
    DROP CONSTRAINT system_notices_kind_check,
    ADD CONSTRAINT system_notices_kind_check CHECK (kind IN ('activity_viewed', 'round_ready', 'round_off'));
CREATE INDEX system_notices_round_idx ON system_notices (round_id) WHERE round_id IS NOT NULL;

-- Nothing new may name an erased account (0103 asks every new foreign key to
-- users for this trigger).
CREATE TRIGGER erased_person_guard BEFORE INSERT OR UPDATE OF created_by ON rounds
    FOR EACH ROW EXECUTE FUNCTION erased_person_guard('created_by:refuse');
CREATE TRIGGER erased_person_guard BEFORE INSERT OR UPDATE OF user_id ON round_answers
    FOR EACH ROW EXECUTE FUNCTION erased_person_guard('user_id:refuse');
