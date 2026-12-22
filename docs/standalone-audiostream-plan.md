# Standalone AudioStream and listener migration

See the [upgrade and recovery guide](standalone-upgrade.md) and [standalone decision](adr/0007-standalone-library.md) for the implemented workflow.

AudioStream will own accounts, the media library, playback and progress. Each listener gets a unique login. Exclude household profiles and alternative media servers. Audiobookshelf (ABS) is a temporary migration source only. New installations must work with a media folder alone. Spokarr remains an optional source wherever it can work independently.

This plan revises the ABS assumptions in ADRs 0001–0006 and the [dashboard plan](admin-dashboard-and-acquisition-plan.md). Preserve the listener experience, edition ranking, account isolation and latest-activity rules. Replace ABS-specific decisions as the corresponding work ships.

## Protect existing accounts first

Before migration, the [login route](../server/src/routes/auth.ts) verifies passwords with ABS. The [session cookie](../server/src/lib/cookie.ts) carries tokens and a user identity. Neither provides a local password verifier. Removing ABS today would break sign-in and renewal.

1. Rehearse on isolated copies. Back up AudioStream data, configuration and secrets, ABS data and media. Test restoration. Inventory all listeners including inactive accounts, library access, disabled accounts, owner access, media paths and pending imports. Report any records that cannot be read. Keep backups private.
2. Ship a transition release while ABS still works. Reserve usernames and preserve existing listener IDs within this installation. Bind each imported identity to its original ABS installation and immutable user ID. Block conflicting names or IDs for review. Never link by username alone. Preserve access restrictions and verify owner recovery separately.
3. Keep signed-in listeners working through the [silent rollout](standalone-upgrade.md#keep-returning-listeners-signed-in). Observe verified source sessions and recheck them against a fresh read-only snapshot at cutover. Import compatible password hashes only at the final switch and upgrade them on successful login. Use manual confirmation if the owner cannot supply a trusted snapshot. Never log passwords or tokens.
4. For listeners who miss the window or cannot verify a password, reserve their account and data. After identity verification, let the owner issue a short-lived, single-use setup code bound to that account. Rate-limit attempts and invalidate used codes. Never auto-create a blank account on failed login. Report remaining unclaimed accounts to the owner.
5. Separate local authentication from remaining ABS operations during migration. A local login alone cannot authorize an ABS request. Keep per-listener access checks until the local library is ready. Never substitute an administrator token for missing listener access.

See OWASP guidance on [password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) and [account recovery](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html).

## Move the library without losing anyone's place

- Mount existing audio read-only first. Inventory files, covers, metadata, editions, multipart ordering, embedded chapters and track offsets. Preserve LibraryItem IDs and track references where possible. Persist old-to-new mappings for changed identifiers. Flag ambiguous matches, especially dramatized editions. Never merge by title alone.
- Serve authenticated byte ranges from local storage. Test seeking, background playback, downloads and incompatible formats across web, Android and iOS. Mark a GrabJob ready only when the local item is playable. Keep discovery usable with no acquisition source configured.
- Import ABS progress, completion, AudioBookmarks and available listening history. Reconcile with local reading positions, SavedBooks, queue and preferences. Compare per-user counts and sample exact positions. Repeated imports must be safe. Preserve timestamps, deliberate rewinds and revision-specific matches.
- Keep the listener URL stable. Test an existing offline download and pending edits on each client across the upgrade. Support old identifiers during reconnect. Test two users on one device and ensure no files or progress cross accounts.
- Verify Spokarr setup, search, request and import with ABS absent. Its [documented setup](https://github.com/BlugDeg/Spokarr) uses ABS. If blocked, report that limitation and keep the integration disabled on standalone installs. Preserve independent acquisition work in the dashboard plan.

## Cutover rehearsal

Run a full upgrade and a fresh install with ABS unreachable. Verify owner recovery, returning and dormant users, denied access, sign-out and sign-in, expired sessions, offline reconnect, playback, resume, bookmarks and acquisition. Show unresolved account and media mappings before cutover. Require a working login or tested recovery route for every enabled user.

Keep one authoritative writer for each record during migration. Pause writes for the final delta, reconcile counts and test before opening local writes. Retain the old installation offline for rollback. Journal subsequent local changes and rehearse replay before reverting to avoid losing new activity. Remove ABS runtime dependencies after verification. Do not delete the original media or backups.

## Listener priorities throughout the transition

1. Measure tap-to-audio time for streaming and downloads. Prefer verified local audio and keep progress sync off the playback startup path.
2. Support offline starts, automatic downloads within a storage budget and reliable reconnect. Show only the impact of unavailable services.
3. Improve Listen, Read and Speed Read handoff with passage alignment and safe fallback for mismatched editions.
4. Prepare the next series entry with listener consent and show when it is ready.
5. Personalize discovery from each listener's activity while respecting library permissions.
6. Add synchronized read-along highlighting for aligned editions.
7. Track listening and reading time, completion and goals per login. Exclude seeks and duplicate offline events.
