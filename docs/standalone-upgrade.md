# Move an existing installation to local playback

New installations can go straight to [local setup](../README.md#start-audiostream). Use this guide if anyone signs in through Audiobookshelf (ABS). The CLI reads the selected source using a temporary administrator credential. It never writes to ABS. The owner credential for AudioStream is separate from a listener login.

The commands below use Bash from the checkout with Docker Compose. The old pinned image in the base Compose file does not contain this feature. The local override builds this checkout. Keep the existing Compose project name, data volume, database path, listener URL and network. If the original installation was configured through environment variables, keep them on the first start as described in the [legacy settings guide](../README.md#migrate-an-environment-configured-installation).

## Before changing anything

1. Back up [the whole AudioStream data mount](../README.md#back-up-and-restore), the source database, source metadata and media. Test restoration on isolated volumes. Leave the original media in place. Keep backups private, including the pre-cutover SQLite backup.
2. Set `AUDIOSTREAM_LIBRARY_PATH` in the Compose project’s `.env` to the host folder containing the selected audiobook library. Review the [mount and naming rules](standalone-media.md). The importer supports one root with the same relative paths as ABS. If the source sees the folder at `/audiobooks`, pass that path as the CLI argument even though AudioStream sees `/media/audiobooks`.
3. Rehearse the entire procedure with copies first. Keep production clients off the rehearsal server. Confirm listener logins, downloads, queued offline edits, deliberate rewinds, series ordering, bookmarks and reading positions. Include a listener who misses the confirmation period. Verify owner code access, then restore from the backup again.
4. Existing installations stay in migration mode until a successful cutover. Leave `AUDIOSTREAM_MODE` unset. If the mode report is unexpected, stop and check your volume and configuration before using it.

## Users and imports

Open **Users** on the owner dashboard to see total listening time, the last 30 days, book count and the last played title. Expand a listener to see time and activity by book. These are recorded listening seconds, so playing faster and skipping chapters do not add extra time. While ABS is connected, the report includes its audiobook sessions from the selected library and any additional AudioStream playback receipts. Matching session IDs count once. Other libraries stay in ABS.

New users created through AudioStream can access explicit content by default. Existing restrictions remain in place. In migration mode the switch updates that user's ABS permission across their accessible libraries. The **Add user** action grants only the selected audiobook library. After cutover the switch applies locally. Changing access cannot remove an existing download from a device.

A new import requests both audio and text when available. The action a listener chooses determines which format opens first. Existing audio-only or ebook-only titles are left alone until someone requests the missing format. The rollout and overview do not start searches for missing copies.

## Keep returning listeners signed in

The transition build can observe returning listeners before the media import is ready. Keep the existing HTTPS address, listener database, owner database, session secret, Audiobookshelf URL and library ID. The host command reads the saved administrator connection and takes an inventory. It does not copy passwords. Run it on the transition release once, then restart only AudioStream so the server loads the inventory. The command below assumes the project already runs the transition image.

```bash
docker compose exec -T audiostream node server/dist/rollout-cli.js start
docker compose restart audiostream
```

The 30-day window is a review period. It does not turn off ABS. Review **Listener rollout** in the owner dashboard. An enabled listener can open the web or mobile app normally. Each signed-in device should connect before the switch. A verified session means ABS confirmed that identity during the window. Legacy devices can share a credential, so the count cannot confirm every device. If the roster changes, repeat the inventory command against the same installation. This keeps the original review date. Investigate identity conflicts instead of renaming or deleting accounts to force a match.

AudioStream stores a keyed digest for each verified credential. ABS continues to authorize requests and enforce permissions. Verification does not grant standalone access. The optional identity import below is required for installations that started this rollout. A host without access to a trusted ABS database backup should use the manual confirmation process instead.

Before replacing a production image, compare its feature set with the target. The production 0.3.1 transition build and standalone checkout have different playback, passage sync, download and acquisition paths. Keep production on the transition image until a compatible release passes a rehearsal with the production schema.

## Check and reserve accounts

```bash
dc() { docker compose -f compose.yaml -f compose.local.yaml "$@"; }
dc up -d --build
dc exec -T audiostream node -e "fetch('http://localhost:5058/api/status').then(r=>r.json()).then(console.log)"
```

Verify that the displayed mode is `migration` and that the source URL and library in the dashboard are correct. The CLI needs read access to all users, their sessions, the library and its covers. Enter a temporary ABS administrator API key privately on the Docker host. Keep it out of command history, files and logs.

```bash
read -rsp 'Temporary ABS administrator key: ' migrationKey
printf '\n'
printf '%s' "$migrationKey" | dc exec -T audiostream node server/dist/migrate-cli.js check /audiobooks
```

Review the report. The check validates the inventory and rolls back test mappings and reservations. A scan probes every track and can take a while. It rejects ambiguous identities, missing or changed recordings, unresolved linked books and active accounts whose library, tag or download restrictions the local server cannot enforce. Explicit-content settings transfer with the account. Restricted listeners only see recordings explicitly classified as non-explicit. Unknown classifications stay hidden. The report counts verified ebook-only records as `ebookOnly` and leaves them in Audiobookshelf without requesting audio. Do not broaden permissions to pass this check. Keep the installation in migration mode if a restriction applies. Disabled users remain disabled. Records outside the selected audio library are counted separately and stay at the source.

```bash
printf '%s' "$migrationKey" | dc exec -T audiostream node server/dist/migrate-cli.js prepare /audiobooks
unset migrationKey
dc exec -T audiostream node server/dist/owner-cli.js list
```

Preparation reserves usernames against their source URL and immutable listener ID. Repeat preparation for new accounts. It does not move playback writes. During a silent rollout there is no confirmation prompt. For a manual migration without a rollout, listeners select **Prepare my login** on Home and confirm their existing password. They can keep it or choose a new one. Both paths keep ABS sign-in until the switch.

## Switch once

Pause new requests and playback on all clients, including direct ABS clients. Let offline devices sync and resolve outstanding acquisitions. Keep ABS available for the final read. Stop AudioStream, take a fresh full backup with the prepared accounts and run the final import from a one-off container on the same network. Leave listener access closed while checking the result.

For a silent rollout, stop AudioStream and pause source changes before making a fresh, transactionally consistent SQLite backup of the same ABS installation. Keep it private and mount only the snapshot read-only in the one-off container. Never use the initial rollout backup for this step. Substitute this command for the manual cutover command below after setting the key.

```bash
printf '%s' "$migrationKey" | dc run --rm --no-deps -T \
  -v /private/final-abs.sqlite:/source/abs.sqlite:ro audiostream \
  node server/dist/migrate-cli.js cutover /audiobooks --identity-snapshot=/source/abs.sqlite
```

The importer matches the prepared source, library, listener IDs, names and account states. It leaves existing local passwords alone. Supported bcrypt hashes are upgraded to Argon2id on the next successful password login. Unsupported hashes stay pending. A password longer than 72 UTF-8 bytes needs recovery. Review `passwordsImported`, `sessionsImported` and any pending accounts against the dashboard before reopening. Only observed credentials that still match the final snapshot can transfer. A changed session secret prevents matching.

For a manual migration without session transfer, use the following sequence.

```bash
dc stop audiostream
read -rsp 'Temporary ABS administrator key: ' migrationKey
printf '\n'
printf '%s' "$migrationKey" | dc run --rm --no-deps -T audiostream node server/dist/migrate-cli.js cutover /audiobooks
unset migrationKey
```

The default command stops on any unconfirmed enabled account. Prefer waiting. If an owner has tested recovery and arranged private contact with each remaining listener, the optional `--allow-recovery` flag after the path keeps those accounts pending. At least one account must already be confirmed. Review the pending and disabled lists and any missed artwork. The CLI makes a pre-cutover SQLite backup and commits the mode, track bindings and imported data in one transaction. If the operation fails, check the mode before retrying. A failed transaction leaves the original source authoritative.

```bash
dc start audiostream
dc exec -T audiostream node server/dist/owner-cli.js list
```

Verify standalone status with ABS unreachable. During a silent rollout, an eligible device exchanges its existing cookie for a local session on its first authenticated request. The exchange window ends after 30 days or at the original credential expiry, whichever comes first. Devices with missing, expired, revoked or unmatched sessions must sign in. Manual migration requires one sign-in per device. Keep the same server URL, username and library layout. Do not clear device data. Use **Listener accounts** after verifying the identity of a pending listener, or issue a private code with `dc exec -T audiostream node server/dist/owner-cli.js recover USERNAME`. The listener selects **Set or reset password with a code** within ten minutes. Source admin rights are never copied. Grant local dashboard access deliberately with `grant-admin USERNAME` after account activation. Granting or revoking access requires a fresh login.

Check playback, progress, bookmarks, queued items, read-along and offline sync before reopening access. Revoke the temporary source key. Preserve the old server offline while validating the release. Retire old ABS connection settings and secrets from the active configuration only after checking rollback backups. Spokarr 0.16.1 requires ABS during setup. Leave it disabled on standalone installations.

## Rollback and later recovery

Keep just one writable server. If the cutover needs to be reversed, stop client writes and stop AudioStream. Preserve the **entire** standalone data directory separately. Create a consistent database copy with the following command and keep the printed file outside the volume you restore.

```bash
dc run --rm --no-deps -T audiostream node server/dist/migrate-cli.js preserve
```

Restore the **full prepared backup** into an empty volume with the original source server, address and settings. Start the transition build in migration mode and verify login and playback. Never open the standalone database with an older binary. New local changes do not automatically appear in ABS.

After repeating cutover, before letting listeners in, mount the trusted preserved copy read-only and replay local activity into the newly migrated database. Use a stopped AudioStream server. This command makes another backup first.

```bash
dc run --rm --no-deps -T -v "$PWD/preserved.db:/recovery.db:ro" audiostream \
  node server/dist/migrate-cli.js replay /recovery.db
```

Replay checks source identity, listener mappings, media fingerprints and ebook revisions. It keeps newer positions including rewinds, applies bookmark changes and deduplicates listening and reading intervals. Unmatched activity aborts the replay. Reconcile account changes, credentials, new books, preferences, queue edits, goals and saved-list changes separately from the preserved copy. Replay does not overwrite them. Verify those changes before allowing normal use.
