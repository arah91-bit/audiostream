# ADR-0003: Book Grouping, Multi-Part GraphicAudio Grabs, and Stateless Orchestrator

- **Status:** Accepted
- **Date:** 2026-12-01

## Context
Audible/Spokarr search returns multiple editions per book (abridged, unabridged, regional variants, and multi-part GraphicAudio splits such as `Part 1 of 2` / `Part 2 of 2`). Non-tech users want one card per book, instant playback once started (even if they close the tab), and no Usenet/indexer error jargon.

## Decision
1. **Grouping & Ranking:** Group Audible results into one `CatalogBook` by normalized `(baseTitle, primaryAuthor)` using the dramatization/part/format regexes from `SortAudiobooks.py`. Rank editions as **GraphicAudio > Unabridged > USA region > Newest**.
2. **Multi-Part GraphicAudio:** When grabbing a multi-part GraphicAudio `Edition`, submit Spokarr grabs for all part ASINs and emit `ready` once Part 1 can play in Audiobookshelf. The orchestrator can trigger an Audiobookshelf scan and match the resulting item if Spokarr has yet to report an Audiobookshelf ID.
3. **Stateless Orchestrator & SSE:** Track `GrabJob` progress by polling Spokarr's persistent request queue and streaming state over `GET /api/jobs/:id/events` (SSE). Spokarr owns submitted acquisition requests. The Fastify BFF persists `SavedBook` records with unstarted-grab metadata, including the order of series grabs that have yet to complete. This lets the BFF resume series grabs in order after a restart and restore submitted jobs from Spokarr and Audiobookshelf.
4. **Autoplay & Failures:** Attempt `audio.play()` automatically when `ready`, falling back to a "Tap to Play" prompt if iOS Safari blocks delayed autoplay. On `not_found` or `failed`, show a plain-English error to the user and send a Pushbullet notification (`PUSHBULLET_API_KEY`) to the admin.

## Consequences
- Spokarr can continue downloads across AudioStream restarts or closed browser tabs. Queued series grabs resume when the listener reconnects.
- Home screen stays clean (no dedicated active-downloads section; progress is shown inline after clicking Play).
