# ADR-0003: Book Grouping, Multi-Part GraphicAudio Grabs, and Stateless Orchestrator

- **Status:** Accepted
- **Date:** 2026-12-01

## Context
Audible/Spokarr search returns multiple editions per book (abridged, unabridged, regional variants, and multi-part GraphicAudio splits such as `Part 1 of 2` / `Part 2 of 2`). Non-tech users want one card per book, playback of a complete production once acquisition finishes, with downloads continuing after they close the tab, and no Usenet/indexer error jargon.

## Decision
1. **Grouping & Ranking:** Group Audible results into one `CatalogBook` by normalized `(baseTitle, primaryAuthor)` using the dramatization/part/format regexes from `SortAudiobooks.py`. Rank editions as **GraphicAudio > Unabridged > USA region > Newest**.
2. **Multipart readiness:** Validate the selected production's part numbers and submit a Spokarr request for each exact ASIN in listening order. Report aggregate progress. Every part request must be available and link to the same Audiobookshelf item before AudioStream checks its playback manifest. Require one continuous track timeline and one ordered chapter sequence, with a runtime consistent with the available catalog runtimes. Emit `ready` only with the verified item ID. Playback and resume then use that item ID for each listener. A part-level title match or separate item IDs leave the job waiting for a complete import.
3. **Stateless Orchestrator & SSE:** Track `GrabJob` progress by polling Spokarr's persistent request queue and streaming state over `GET /api/jobs/:id/events` (SSE). No local SQLite database was used in Phase 1; in Phase 2, a lightweight per-user SQLite store on the Fastify BFF persists `SavedBook` (including unstarted-grab tracking), `PlayQueueItem`, and `UserPreferences`, while `GrabJob` pipeline orchestration remains statelessly backed by Spokarr's persistent request queue.
4. **Autoplay & Failures:** Attempt `audio.play()` automatically when `ready`, falling back to a "Tap to Play" prompt if iOS Safari blocks delayed autoplay. On `not_found` or `failed`, show a plain-English error to the user and send a Pushbullet notification (`PUSHBULLET_API_KEY`) to the admin.

## Consequences

- Concurrent Play requests for the same ordered ASINs share a job. The persisted Spokarr requests identify parts already underway or imported after a restart.
- Spokarr currently imports each request into a separate folder and returns one item ID per request. Its public request API exposes the linked item ID and does not expose an unimported source or a production-level publication operation. A compatible importer must stage all ordered parts outside the watched library, publish one complete folder, and link each exact part request to that item. AudioStream leaves existing Spokarr imports and Audiobookshelf files in place. Stock Spokarr alone cannot complete this multipart path.
- Started downloads always finish in Spokarr even across container restarts or closed browser tabs.
- Home screen stays clean (no dedicated active-downloads section; progress is shown inline after clicking Play).
