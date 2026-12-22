//go:build integration

package discordimport

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

// bigTemplate is a template at the limits a real archive of a large server
// reaches: roleCount roles, 30 categories and 500 channels, most with overwrites for
// several roles.
func bigTemplate(roleCount int) string {
	var roles, chans []string
	roles = append(roles, `{"id":0,"name":"@everyone","permissions":"1071698660929","color":0,"position":0}`)
	for i := 1; i <= roleCount; i++ {
		roles = append(roles, fmt.Sprintf(`{"id":%d,"name":"Role %d","permissions":"%d","color":%d,"hoist":%t,"mentionable":%t,"position":%d}`,
			1000+i, i, 3072+(i%7)*8192, (i*37)%16777215, i%5 == 0, i%3 == 0, i))
	}
	for c := 1; c <= 30; c++ {
		chans = append(chans, fmt.Sprintf(`{"id":%d,"type":4,"name":"Category %d","position":%d,"permission_overwrites":[{"id":%d,"type":0,"allow":"1024","deny":"0"}]}`, c, c, c, 1000+c))
	}
	for i := 1; i <= 500; i++ {
		kind := []int{0, 0, 0, 2, 5, 15, 13}[i%7]
		var ow []string
		for k := 0; k < 4; k++ {
			ow = append(ow, fmt.Sprintf(`{"id":%d,"type":0,"allow":"%d","deny":"%d"}`, 1000+1+(i*7+k*13)%roleCount, 1024*(k%2), 2048*((k+1)%2)))
		}
		chans = append(chans, fmt.Sprintf(`{"id":%d,"type":%d,"name":"chan-%d","position":%d,"parent_id":%d,"topic":"t","permission_overwrites":[%s]}`,
			5000+i, kind, i, i%17, 1+i%30, strings.Join(ow, ",")))
	}
	return `{"code":"BigArchive1","name":"Big Server","serialized_source_guild":{"name":"Big Server","roles":[` + strings.Join(roles, ",") +
		`],"channels":[` + strings.Join(chans, ",") + `]}}`
}

// An archive at the limits applies in one transaction in reasonable time,
// keeps the existing roles' order, and undoing it (messages written in the
// meantime included) leaves exactly what was there before.
func TestALargeArchiveAppliesAndUndoesCleanly(t *testing.T) {
	w := newWorld(t)
	srv, _ := serveTemplate(t, bigTemplate(200))
	w.im.Fetcher = loopbackFetcher(srv.URL)
	ctx := context.Background()
	beforeRoles := w.state(`SELECT name FROM roles ORDER BY position, name`)
	beforeChans := w.state(`SELECT id, name, category_id, sort_order FROM channels ORDER BY id`)

	start := time.Now()
	plan := w.preview(w.admin)
	t.Logf("preview: %v, counts %+v", time.Since(start), plan.Counts)
	start = time.Now()
	rec, err := w.im.Apply(ctx, w.admin, "adm", applyReq(plan))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("apply: %v, record %+v", time.Since(start), rec.Counts)
	if rec.Counts != plan.Counts {
		t.Fatalf("record counts %+v, plan %+v", rec.Counts, plan.Counts)
	}
	// The imported roles sit below every role that was there.
	var lowestOld, highestNew int
	w.must(w.p.QueryRow(ctx, `SELECT
		(SELECT MIN(position) FROM roles WHERE NOT is_everyone AND id NOT IN (SELECT object_id FROM discord_import_objects)),
		(SELECT MAX(position) FROM roles WHERE id IN (SELECT object_id FROM discord_import_objects))`).Scan(&lowestOld, &highestNew))
	if highestNew >= lowestOld {
		t.Fatalf("imported roles reach position %d, the existing ones start at %d", highestNew, lowestOld)
	}
	// Members write in the new channels meanwhile.
	w.must(func() error {
		_, err := w.p.Exec(ctx, `INSERT INTO messages (channel_id, user_id, content)
			SELECT c.id, $1, 'hello' FROM channels c JOIN discord_import_objects o ON o.object_id = c.id AND o.kind = 'channel' LIMIT 40`, w.owner.ID)
		return err
	}())
	if _, err := w.im.Undo(ctx, w.admin, rec.ID, UndoRequest{}); err == nil {
		t.Fatal("undo without accepting the message loss succeeded")
	}
	start = time.Now()
	res, err := w.im.Undo(ctx, w.admin, rec.ID, UndoRequest{AcceptMessageLoss: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("undo: %v, removed %+v", time.Since(start), res.Removed)
	if res.Removed != rec.Counts {
		t.Fatalf("removed %+v, created %+v", res.Removed, rec.Counts)
	}
	if got := w.state(`SELECT name FROM roles ORDER BY position, name`); got != beforeRoles {
		t.Errorf("roles after undo:\n%s\nwant:\n%s", got, beforeRoles)
	}
	if got := w.state(`SELECT id, name, category_id, sort_order FROM channels ORDER BY id`); got != beforeChans {
		t.Errorf("channels after undo differ")
	}
}

// The role limit is reported by the preview, before the confirmations.
func TestPreviewRefusesAnImportThatExceedsTheRoleLimit(t *testing.T) {
	w := newWorld(t)
	srv, _ := serveTemplate(t, bigTemplate(250))
	w.im.Fetcher = loopbackFetcher(srv.URL)
	_, err := w.im.Preview(context.Background(), w.admin, "BigArchive1", nil)
	wantStatus(t, "preview of 250 roles on a server that has some", err, http.StatusConflict)
}
