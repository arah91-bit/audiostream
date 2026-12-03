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
An acquisition of an **Edition** for a listener who requests an unowned **CatalogBook**. A series grab can queue multiple **GrabJobs** in reading order, and a multi-part **Edition** becomes ready once its first part can play.

### `PlaybackSession`
An active Audiobookshelf listening session (`/api/items/:id/play`, synced via `/api/session/:id/sync`) bound to the logged-in user's ABS token. Tracks current time, chapters, playback speed, and sleep timer state.

### `SavedBook`
A per-user record persisted in AudioStream's SQLite store representing a `CatalogBook` that the user bookmarked for later (`isBookmarked`) and/or an active or ready-but-unstarted `GrabJob` (`unstartedGrab`) surfaced in the `Saved` tab. Distinct from `AudioBookmark`: `SavedBook` tracks a book in the user's Saved list, whereas `AudioBookmark` is a timestamped position within a playing book.

### `AudioBookmark`
A timestamped position bookmark (`libraryItemId`, `title`, `time`, `createdAt`) inside a `LibraryItem`, created/listed/deleted via the Now Playing Bookmarks drawer and synced with Audiobookshelf. Distinct from `SavedBook`.

### `PlayQueueItem`
An entry in the user's per-user reorderable Play Queue (`book`, `edition`, `addedAt`, `source`: `'manual' | 'series'`), persisted in AudioStream's SQLite store and mirrored locally for offline/cross-device sync.

### `OfflineDownloadRecord`
A browser-cached offline copy of an owned `LibraryItem` (`libraryItemId`, `book`, `session`, `trackUrls`, `totalBytes`, `downloadedAt`) stored in IndexedDB / Cache Storage for offline playback and reconnect sync.

### `UserPreferences`
A listener’s account-wide choices for appearance, listening, downloads, and Now Playing controls.

### `BookNote`
A listener’s private free-form text for a single **CatalogBook**, available from its detail view and Now Playing.

### `BookRating`
A listener’s personal score of one to five stars for a single **CatalogBook**.

### `SeriesCharacterNote`
An entry in a listener’s character glossary for a series. The same entry is available from each **CatalogBook** in the series.

### `AudioStreamBackup`
A portable copy of a listener’s **UserPreferences**, **SavedBooks**, **PlayQueueItems**, **BookRatings**, **BookNotes**, and **SeriesCharacterNotes**.
