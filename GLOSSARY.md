# AudioStream Domain Glossary

Single-context domain vocabulary for `/srv/docker/audiostream`. Use these exact terms in code, APIs, tests, and documentation.

## Core Entities

### `LibraryItem`
An audiobook already present in the Audiobookshelf `AudioBooks` library (`e5f1c743-dd7e-4ac9-878e-0f7438c7ca2b`), identified by `libraryItemId` (`absId`). Playable immediately with full chapter metadata and per-user progress sync.

### `CatalogBook`
A book presented in search or discovery, grouping one or more **Editions** of the same work. It can be available as a **LibraryItem** or acquirable on demand.

### `Edition`
A specific Audible/Spokarr release of a `CatalogBook`, identified by one or more `asin` values (a single ASIN for standard editions, or ordered part ASINs for multi-part GraphicAudio splits). Ranked by preference: **GraphicAudio > Unabridged > USA region > Newest release**.

### `GrabJob`
An on-demand acquisition workflow triggered when a user clicks **Play** on an unowned `CatalogBook`. Backed statelessly by Spokarr's persistent request queue. Transitions through `searching` → `downloading` (with `%` progress) → `processing` (importing & ABS scan) → `ready` (with `libraryItemId`) or `failed`. For multi-part GraphicAudio editions, grabs all part ASINs and becomes `ready` as soon as Part 1 is available.

### `PlaybackSession`
One listener's session with a **LibraryItem**, used to record listening position and time listened.

### `SavedBook`
A per-user record persisted in AudioStream's SQLite store representing a `CatalogBook` that the user bookmarked for later (`isBookmarked`) and/or an active or ready-but-unstarted `GrabJob` (`unstartedGrab`) surfaced in the `Saved` tab. Distinct from `AudioBookmark`: `SavedBook` tracks a book in the user's Saved list, whereas `AudioBookmark` is a timestamped position within a playing book.

### `AudioBookmark`
A timestamped position bookmark (`libraryItemId`, `title`, `time`, `createdAt`) inside a `LibraryItem`, created/listed/deleted via the Now Playing Bookmarks drawer and synced with Audiobookshelf. Distinct from `SavedBook`.

### `PlayQueueItem`
An entry in the user's per-user reorderable Play Queue (`book`, `edition`, `addedAt`, `source`: `'manual' | 'series'`), persisted in AudioStream's SQLite store and mirrored locally for offline/cross-device sync.

### `OfflineDownloadRecord`
A browser-cached offline copy of an owned `LibraryItem` (`libraryItemId`, `book`, `session`, `trackUrls`, `totalBytes`, `downloadedAt`) stored in IndexedDB / Cache Storage for offline playback and reconnect sync.

### `UserPreferences`
Per-user settings (`theme`, `defaultSpeed`, `skipForwardSeconds`, `skipBackSeconds`, `updatedAt`) persisted in AudioStream's SQLite store and mirrored locally for cross-device sync.
