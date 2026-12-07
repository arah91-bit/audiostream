# AudioStream Domain Glossary

Single-context domain vocabulary for `/srv/docker/audiostream`. Use these exact terms in code, APIs, tests, and documentation.

## Core Entities

### `LibraryItem`
An audiobook already present in the installation’s selected Audiobookshelf library, identified by `libraryItemId`. A listener can play it immediately and keep their own listening position.

### `CatalogBook`
A book presented in search or discovery, grouping one or more **Editions** of the same work. It can be available as a **LibraryItem** or acquirable on demand.

### `Edition`
A specific Audible/Spokarr release of a `CatalogBook`, identified by one or more `asin` values (a single ASIN for standard editions, or ordered part ASINs for multi-part GraphicAudio splits). The active **QualityProfile** ranks complete Editions for the main Play action. Listeners may explicitly select an Edition.

### `QualityProfile`
A named installation-wide set of ordered quality rules. The default applies GraphicAudio, newest edition release date, highest bitrate, and M4B preference in that order. Prefer instant playback gives an eligible library copy priority by default.

### `GrabJob`
An on-demand acquisition workflow triggered when a user clicks **Play** on an unowned `CatalogBook`. Backed statelessly by Spokarr's persistent request queue. Transitions through `searching` → `downloading` (with `%` progress) → `processing` (importing & ABS scan) → `ready` (with `libraryItemId`) or `failed`. For multipart GraphicAudio editions, requests every ordered part ASIN and becomes `ready` only when Audiobookshelf exposes one verified complete item.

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
