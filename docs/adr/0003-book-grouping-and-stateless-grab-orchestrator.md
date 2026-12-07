# ADR-0003: Book Grouping, Multi-Part GraphicAudio Grabs, and Stateless Orchestrator

- **Status:** Accepted
- **Date:** 2026-12-01

## Context
Audible/Spokarr search returns multiple editions per book (abridged, unabridged, regional variants, and multi-part GraphicAudio splits such as `Part 1 of 2` / `Part 2 of 2`). Non-tech users want one card per book, playback of a complete production once acquisition finishes, with downloads continuing after they close the tab, and no Usenet/indexer error jargon.

## Decision
1. **Grouping & Ranking:** Group Audible results into one `CatalogBook` by normalized `(baseTitle, primaryAuthor)` using the dramatization/part/format regexes from `SortAudiobooks.py`. Rank editions as **GraphicAudio > Unabridged > USA region > Newest**.
2. **Multipart readiness:** Validate the selected production's part numbers and submit a Spokarr request for each exact ASIN in listening order. Report aggregate progress. Every exact part request must be available. A shared Audiobookshelf item ID on all part requests can identify a completed upstream import. In staged mode, AudioStream reads each exact request's distinct Audiobookshelf item from the dedicated staging library, assembles the verified audio outside the watched library, and publishes one folder by atomic rename. The folder name is derived from the ordered ASINs. Its provenance file records the exact ASINs, request IDs, source item IDs, and published track and chapter order. AudioStream finds the published item by its exact path and verifies the scan against that manifest. Both modes require a continuous timeline with ordered chapters and a runtime consistent with the source evidence. Emit `ready` only for listeners with access to the verified item. Playback and resume use that single item ID.
3. **Stateless Orchestrator & SSE:** Track `GrabJob` progress by polling Spokarr's persistent request queue and streaming state over `GET /api/jobs/:id/events` (SSE). No local SQLite database was used in Phase 1; in Phase 2, a lightweight per-user SQLite store on the Fastify BFF persists `SavedBook` (including unstarted-grab tracking), `PlayQueueItem`, and `UserPreferences`, while `GrabJob` pipeline orchestration remains statelessly backed by Spokarr's persistent request queue.
4. **Autoplay & Failures:** Attempt `audio.play()` automatically when `ready`, falling back to a "Tap to Play" prompt if iOS Safari blocks delayed autoplay. On `not_found` or `failed`, show a plain-English error to the user and send a Pushbullet notification (`PUSHBULLET_API_KEY`) to the admin.

## Consequences

- Concurrent Play requests for the same ordered ASINs share a job. The persisted Spokarr requests identify parts already underway or imported after a restart.
- Stock Spokarr imports each request into a separate folder and does not expose a production-level publication operation. A [separate, opt-in Spokarr connection](../self-hosting/operations.md#enable-multipart-spokarr-imports) targets a private Audiobookshelf staging library. Its individual import records and media stay in place. AudioStream copies the source audio with FFmpeg stream copy, assigns global track numbers, and writes one chapter timeline before publication. The folder and provenance survive BFF restarts. A failed transfer leaves the target untouched, and competing publication attempts converge on the same nonempty directory.
- Started downloads always finish in Spokarr even across container restarts or closed browser tabs.
- Home screen stays clean (no dedicated active-downloads section; progress is shown inline after clicking Play).
