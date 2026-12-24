VERDICT: NO BLOCKER (0 BLOCKER, 0 SHOULD-FIX, 3 NIT), after two rounds

Independent, read-only review of #1056 (round 2, server) at `c6d46202a0ca04b59c258fd84bb59a56acedbc27`, by an agent that wrote none of it. The first round, at `85e1ef015e613c4358b99817b7473b6e3c4557bb`, refused the change.

CODEOWNERS paths in the change: `internal/audit`, `internal/automod`, `internal/auth/account`, `internal/httpx`, `internal/perm` (one exported constant), `scripts/backup.sh`.

## First round: findings and what was done
1. BLOCKER, `scripts/backup.sh`: after a failed restore test the last backup that passed could be removed when `BACKUP_DIR` ended in a slash, and the readable backups could go while the kept one was damaged. Fixed: one absolute spelling of the folder, names compared instead of paths, the kept backup is checked before anything is removed, and in doubt nothing is removed.
2. BLOCKER, Discord import: channels that are read-only at Discord became writable, without a note. Fixed: *Send messages* is carried over like *View channels* and *Connect*; the preview lists what is not carried over.
3. SHOULD-FIX, five sentences of the pull request text claimed more than the code does. Corrected, also in `doc/moderation.md`.
4. SHOULD-FIX, a bot or webhook over the new bound was not told how long to wait. Fixed.
5. SHOULD-FIX, a webhook with a large body of unknown length read 400 instead of 429. Fixed.
6. SHOULD-FIX, two places were not given back after a panic. Fixed.
7. SHOULD-FIX, a role that is only an administrator at Discord stayed out without a note. Fixed: it is named.

## Second round: what was checked
- **Can a good backup be deleted?** Spellings of the folder and links, damage to the kept backup, a note that is missing, empty, wrong or cannot be written, a run without a restore test, a wrong clock, two runs at once, two installations in one folder once each has passed a restore test, encrypted backups. In each case the last backup that passed stays, or nothing is removed.
- **Can it stop removing old backups and fill the disk?** Not on a host with one deployment folder and one `BACKUP_DIR`. Simulated on Debian with the script itself and stand-ins for Docker and the days: backups written by the scripts of 0.9.0 to 3.3.34 go on time; 34 days with two backups a day keep 30; 30 days of failed restore tests keep 16, the last good one among them; the next good run brings it back to 15. If the very first run with the new script fails its restore test, nothing goes until one passes, as with the old script. It stops, with a warning in the output, when a second folder uses the same `BACKUP_DIR`, also after a single run from a copy of the deployment folder, and when the deployment folder moves. Deleting the note named in the warning ends that.
- **Import:** 20,000 random servers of my own with other seeds, all six other channel rights included: nobody sees, joins or writes where Discord does not let them. A template without `@everyone` is imported closed.
- **The rest of the difference:** the merge with `main` (two conflicts, both sides kept), no migration, no new setting, `docker-compose.yml` unchanged.

## What was run
- On this commit: the 13 retention tests and the unit tests of `discordimport`, `httpx`, `chat/readstate`, `webhook`, `audit` and `media`. All pass. The integration tests of the first round were not repeated here; the CI ran them.
- With the repairs of this round taken out again: 11 of the 13 retention tests fail, and at least one test for each repair in the import, the bounds, the webhook and the unread summary.
- Own runs: seven courses of up to 50 simulated days on one host, and the import check above.

## Findings of the second round
- NIT 1. When a run passes but removes nothing because of a second installation, it still ends with exit code 0. Only the warning in the log says it; the status page does not.
- NIT 2. `backup.sh` now prints the real path of the backup. A script around it that compares this path with its own spelling of `BACKUP_DIR` must use the real path too. The script in `doc/updating.md` is not affected.
- NIT 3. As before, a run that is killed leaves an incomplete folder that no later run removes.

## Not checked
Browser tests on this machine, a real multi-gigabyte backup, the author's memory measurements. In the pull request's CI all required checks passed; the Firefox call test failed at a place that is known to be unsteady, and four of the six macOS call jobs, which are not required and do not finish on `main` either, were cut off.
