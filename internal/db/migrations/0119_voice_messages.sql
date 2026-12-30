-- Voice messages (plan C) and the table their text will use (plan D).
-- The feature stays shut: no route serves a voice message until messages.voice
-- is turned on, and nothing here rewrites a stored file.
--
-- media.voice_ms and media.voice_peaks are added with no default, so the
-- table is not rewritten. The check is NOT VALID, the same way 0106 adds
-- its checks: every existing row has NULL in both columns, new rows are
-- checked, and nothing scans media under the lock. Measured on 1,000,000
-- media rows (239 MB): under 10 ms in all, the relfilenode unchanged. It
-- waits for a reader of media, such as a running pg_dump, and then
-- finishes; while it waits, later reads of media queue behind it. The
-- server answers nobody before its migrations ran, so what a member sees
-- is a start that takes as long as that dump.
-- 0117 and 0118 are not required: this file does not name their tables.
--
-- voice_texts is the queue of the text step and its result: one row per file,
-- written when a member asks. state is waiting, running, done, none (there is
-- no text) or removed (the author took it away). tries counts the runs of the
-- program, so a restart goes on where the queue was. asked_by names the member
-- who asked; it is emptied when the job is done and when that account is
-- erased (the row is someone else's). The text goes with its file, whether
-- the row of the file is deleted or the file is only marked as removed
-- (auto-delete, retention, the admin's delete).
ALTER TABLE media ADD COLUMN voice_ms INT;
ALTER TABLE media ADD COLUMN voice_peaks BYTEA;
ALTER TABLE media ADD CONSTRAINT media_voice_shape
    CHECK (
        (voice_ms IS NULL AND voice_peaks IS NULL)
        -- A NULL result passes a CHECK, so each column is asked for by name.
        OR (voice_ms IS NOT NULL AND voice_peaks IS NOT NULL
            AND voice_ms > 0 AND voice_ms <= 300000 AND octet_length(voice_peaks) = 64)
    ) NOT VALID;

CREATE TABLE voice_texts (
    media_id UUID PRIMARY KEY REFERENCES media (id) ON DELETE CASCADE,
    state    TEXT NOT NULL CHECK (state IN ('waiting', 'running', 'done', 'none', 'removed')),
    tries    SMALLINT NOT NULL DEFAULT 0,
    text     TEXT,
    asked_by UUID REFERENCES users (id),
    made_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX voice_texts_queue_idx ON voice_texts (made_at) WHERE state IN ('waiting', 'running');
CREATE INDEX voice_texts_asked_by_idx ON voice_texts (asked_by) WHERE asked_by IS NOT NULL;

-- Nothing new may name an erased account (0103 asks every new foreign key to
-- users for this trigger). asked_by is cleared: the row belongs to the file.
CREATE TRIGGER erased_person_guard BEFORE INSERT OR UPDATE OF asked_by ON voice_texts
    FOR EACH ROW EXECUTE FUNCTION erased_person_guard('asked_by:clear');

CREATE FUNCTION voice_text_goes_with_its_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM voice_texts WHERE media_id = NEW.id;
    RETURN NULL;
END
$$;
CREATE TRIGGER voice_text_goes_with_its_file AFTER UPDATE OF is_deleted ON media
    FOR EACH ROW WHEN (NEW.is_deleted AND NEW.voice_ms IS NOT NULL)
    EXECUTE FUNCTION voice_text_goes_with_its_file();
