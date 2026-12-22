# AudioStream Domain Glossary

Single-context domain vocabulary for `/srv/docker/audiostream`. Use these exact terms in code, APIs, tests, and documentation.

## Core Entities

### `LibraryItem`
An audiobook already present in the installation’s selected Audiobookshelf library, identified by `libraryItemId`. A listener can play it immediately and keep their own listening position.

### `CatalogBook`
A book presented in search or discovery, grouping one or more **Editions** of the same work. It can be available as a **LibraryItem** or acquirable on demand.

### `Edition`
A specific recording of a **CatalogBook**, including its performance and any ordered parts. An Edition can have several sources or playable copies. The active **QualityProfile** ranks complete Editions for the main Play action. A listener may select an Edition explicitly.

### `QualityProfile`
A named installation-wide set of ordered quality rules. The default applies GraphicAudio, newest edition release date, highest bitrate, and M4B preference in that order. Prefer instant playback gives an eligible library copy priority by default.

### `GrabJob`
An on-demand acquisition and import of a selected **Edition**, shared by listeners who requested that recording. It progresses through searching, downloading, and processing to ready or failed. A ready job points to one verified complete **LibraryItem**, including when the Edition consists of several parts.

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
A listener’s account-wide choices for appearance, listening, downloads, and Now Playing controls.

### `BookNote`
A listener’s private free-form text for a single **CatalogBook**, available from its detail view and Now Playing.

### `BookRating`
A listener’s personal score of one to five stars for a single **CatalogBook**.

### `SeriesCharacterNote`
An entry in a listener’s character glossary for a series. The same entry is available from each **CatalogBook** in the series.

### `AudioStreamBackup`
A portable copy of a listener’s **UserPreferences**, **SavedBooks**, **PlayQueueItems**, **BookRatings**, **BookNotes**, and **SeriesCharacterNotes**.
