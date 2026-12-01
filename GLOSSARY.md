# AudioStream Domain Glossary

Single-context domain vocabulary for `/srv/docker/audiostream`. Use these exact terms in code, APIs, tests, and documentation.

## Core Entities

### `LibraryItem`
An audiobook already present in the Audiobookshelf `AudioBooks` library (`e5f1c743-dd7e-4ac9-878e-0f7438c7ca2b`), identified by `libraryItemId` (`absId`). Playable immediately with full chapter metadata and per-user progress sync.

### `CatalogBook`
A unified, deduplicated book card presented in search or discovery rows. Groups one or more `Edition` records under a single normalized `(baseTitle, primaryAuthor)` key (stripping dramatization, format, and part markers such as `(Dramatized Adaptation)` or `(Part 1 of 2)`). Carries `inLibrary` status when matched to a `LibraryItem`.

### `Edition`
A specific Audible/Spokarr release of a `CatalogBook`, identified by one or more `asin` values (a single ASIN for standard editions, or ordered part ASINs for multi-part GraphicAudio splits). Ranked by preference: **GraphicAudio > Unabridged > USA region > Newest release**.

### `GrabJob`
An on-demand acquisition workflow triggered when a user clicks **Play** on an unowned `CatalogBook`. Backed statelessly by Spokarr's persistent request queue (no separate AudioStream database). Transitions through `searching` → `downloading` (with `%` progress) → `processing` (importing & ABS scan) → `ready` (with `libraryItemId`) or `failed`. For multi-part GraphicAudio editions, grabs all part ASINs and becomes `ready` as soon as Part 1 is available.

### `PlaybackSession`
An active Audiobookshelf listening session (`/api/items/:id/play`, synced via `/api/session/:id/sync`) bound to the logged-in user's ABS token. Tracks current time, chapters, playback speed, and sleep timer state.
