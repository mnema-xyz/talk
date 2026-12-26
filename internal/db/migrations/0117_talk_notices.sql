-- "Anna is in the Talk": a member asks to be told when somebody waits in a
-- Talk.
--
-- talk_notices: one row per member and Talk that ever had the bell on. told_at
--   is when that member was last told about that Talk; it stays when the bell
--   is switched off, so that switching it on again buys no second notice.
--   Nothing records who was announced to whom.
-- talk_notice_prefs: may_be_named is the member's own switch (on for everybody
--   who has no row: namedByDefault in internal/talknotice says the same),
--   started_at when they last started a notice, quiet_from and quiet_to the
--   quiet hours in minutes of the day in time_zone, which comes with the bell.
-- talk_occupied: when somebody was last in a Talk, without names.
--
-- Only new, empty tables: no row is read or rewritten. users and channels are
-- locked against writes for the moment the references to them are added: 0.03 to
-- 0.15 s for the whole file with 100,000 accounts. A backup that is reading
-- them does not hold it up.
CREATE TABLE talk_notices (
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    bell       BOOLEAN NOT NULL,
    told_at    TIMESTAMPTZ,
    PRIMARY KEY (user_id, channel_id)
);
-- For who has the bell of a Talk, and for the deletion of a channel.
CREATE INDEX talk_notices_channel_idx ON talk_notices (channel_id);

CREATE TABLE talk_notice_prefs (
    user_id      UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    may_be_named BOOLEAN NOT NULL DEFAULT TRUE,
    started_at   TIMESTAMPTZ,
    quiet_from   SMALLINT NOT NULL DEFAULT 1380 CHECK (quiet_from BETWEEN 0 AND 1439),
    quiet_to     SMALLINT NOT NULL DEFAULT 540 CHECK (quiet_to BETWEEN 0 AND 1439),
    time_zone    VARCHAR(64)
);

CREATE TABLE talk_occupied (
    channel_id UUID PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
    seen_at    TIMESTAMPTZ NOT NULL
);

-- Nothing new may name an erased account (0103 asks every new foreign key to
-- users for this trigger).
CREATE TRIGGER erased_person_guard BEFORE INSERT OR UPDATE OF user_id ON talk_notices
    FOR EACH ROW EXECUTE FUNCTION erased_person_guard('user_id:refuse');
CREATE TRIGGER erased_person_guard BEFORE INSERT OR UPDATE OF user_id ON talk_notice_prefs
    FOR EACH ROW EXECUTE FUNCTION erased_person_guard('user_id:refuse');
