//go:build integration

package db_test

import (
	"context"
	_ "embed"
	"testing"
)

//go:embed migrations/0119_voice_messages.sql
var voiceMessagesSQL string

// The files that are there stay as they are, and a new row has both voice
// columns or neither.
func TestVoiceMessagesMigrationKeepsFilesAndChecksNewOnes(t *testing.T) {
	p := starterDB(t)
	ctx := context.Background()
	if err := p.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	tx := beginRolledBack(t, p)
	exec := func(sql string) {
		t.Helper()
		if _, err := tx.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	exec(`DROP TRIGGER voice_text_goes_with_its_file ON media; DROP FUNCTION voice_text_goes_with_its_file();
		DROP TABLE voice_texts; ALTER TABLE media DROP COLUMN voice_ms, DROP COLUMN voice_peaks`)
	insert := `INSERT INTO media (uploader_id, s3_bucket, s3_key, original_filename, mime_type, size_bytes)
		SELECT id, 'b', gen_random_uuid()::text, 'a', 'audio/mp4', 1 FROM users WHERE username = 'uploader'`
	exec(`INSERT INTO users (username, display_name, password_hash) VALUES ('uploader', 'u', 'x')`)
	exec(insert)
	exec(voiceMessagesSQL)
	exec(insert)
	var files, voices int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*), COUNT(voice_ms) FROM media`).Scan(&files, &voices); err != nil || files != 2 || voices != 0 {
		t.Fatalf("files %d, voices %d, %v", files, voices, err)
	}
	for name, set := range map[string]string{
		"length alone": `voice_ms = 1`,
		"peaks alone":  `voice_peaks = decode(repeat('00', 64), 'hex')`,
		"63 peaks":     `voice_ms = 1, voice_peaks = decode(repeat('00', 63), 'hex')`,
		"too long":     `voice_ms = 300001, voice_peaks = decode(repeat('00', 64), 'hex')`,
		"no length":    `voice_ms = 0, voice_peaks = decode(repeat('00', 64), 'hex')`,
	} {
		exec(`SAVEPOINT s`)
		if _, err := tx.Exec(ctx, `UPDATE media SET `+set); err == nil {
			t.Errorf("%s was taken", name)
		}
		exec(`ROLLBACK TO SAVEPOINT s`)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO voice_texts (media_id, state) SELECT id, 'lost' FROM media LIMIT 1`); err == nil {
		t.Error("a state nobody works was taken")
	}
}
