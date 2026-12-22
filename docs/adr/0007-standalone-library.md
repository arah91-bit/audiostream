# AudioStream owns listener identity and local playback

Accepted for standalone installations. This supersedes the required Audiobookshelf integration in ADRs 0001–0006 after migration. Their existing session and progress rules apply during the transition.

Every listener has a unique login. Fastify authenticates opaque local sessions, keeps the existing listener and LibraryItem identifiers during import, serves byte ranges from a read-only mount and stores positions, AudioBookmarks and listening events in SQLite. Clients retain the same playback API and per-server download scope. The owner manages access independently of listener sign-in.

Discovery uses the local library and listener activity. Optional acquisition cannot mark an item ready until a local scan finds the recording. Read-along timing maps must match both the audio and ebook revisions. A newer intentional rewind still wins.

Fresh installations start locally. Existing installations move once through the [upgrade process](../standalone-upgrade.md). ABS is a temporary migration source. No alternative media server or household profile system is part of this decision.
