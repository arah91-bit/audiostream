# AudioStream Ecosystem Analysis: Fixes, Improvements & Borrowable Features

> **Scope:** Primary-source analysis of 7 open-source audiobook servers and players against `/srv/docker/audiostream` (Fastify BFF + React/Vite/Tailwind PWA backed by Audiobookshelf + Spokarr, with Capacitor planned for Phase 2).
>
> **Repositories analyzed** *(note: `advplyr/audiobookshelf-app` was listed twice in the request; 7 unique repositories were inspected via source trees, READMEs, releases, and key source files)*:
> 1. [`advplyr/audiobookshelf`](https://github.com/advplyr/audiobookshelf) — Self-hosted audiobook/podcast server (Node.js)
> 2. [`advplyr/audiobookshelf-app`](https://github.com/advplyr/audiobookshelf-app) — Official mobile app (Nuxt/Vue + Capacitor + native Android/iOS)
> 3. [`ListenUpApp/ListenUp`](https://github.com/ListenUpApp/ListenUp) — Offline-first KMP audiobook platform (Android, iOS, Web + Ktor server)
> 4. [`M1sterMo/VoicePlus`](https://github.com/M1sterMo/VoicePlus) — Local Android audiobook player (Kotlin, fork of Voice)
> 5. [`flackbash/AudioAnchor`](https://github.com/flackbash/AudioAnchor) — Clean offline Android audiobook/podcast player (Java)
> 6. [`TortugaPower/BookPlayer`](https://github.com/TortugaPower/BookPlayer) — Native iOS/watchOS audiobook player with ABS/Jellyfin/Hardcover support (Swift)
> 7. [`pounat/absorb`](https://github.com/pounat/absorb) — Modern cross-platform Audiobookshelf client (Flutter/Dart)

---

## Executive Summary & Repository Profiles

| Repository | Stack | Core Lens for AudioStream | Standout Ideas to Borrow |
| --- | --- | --- | --- |
| **audiobookshelf** | Node.js / Express | Upstream backend capabilities AudioStream isn't using yet | v2.26+ refresh tokens, v2.36 lightweight `/api/me/*` endpoints, `/api/me/listening-stats` & `/api/me/stats/year/:year`, batch progress sync, session management, HTML sanitization, HLS transcoding, Socket.IO real-time events |
| **audiobookshelf-app** | Vue + Capacitor + Kotlin/Swift | Reference Capacitor/ABS mobile patterns & battle-tested fixes | Millisecond seek precision, restart finished items at 0, chapter durations, sleep timer fade-out/rewind/chime, background download resume, landscape player, client logs, Cast & Android Auto (Phase 2) |
| **ListenUp** | Kotlin Multiplatform + Web (`hls.js`) | Highest-rigor sync, playback state machines, and web UX | Half-open stream idle watchdog, reconnecting state, closing-credits auto-finish, end-of-chapter timer surviving skips, clock-skew-aware sync diagnostics, wide-screen split player, keyboard shortcuts, part dividers, a11y |
| **VoicePlus** | Kotlin / Compose | Listener ergonomics, history, and library organization | Auto-enable sleep timer by bedtime window, wall-clock remaining time at playback speed, listening logs & stats with relisten counts, personal shelves & series stacks, 1–5★ ratings, customizable player toolbar, character lists |
| **AudioAnchor** | Java / Android | Simple, zero-friction UX polish & reliability | Fade-out + shake-to-reset sleep timer with customizable quick presets, natural title/track sorting (`Track 2` before `Track 10`), pinning items, system-theme follow, `−`/`+` speed nudges, restart finished track from 0 |
| **BookPlayer** | Swift / SwiftUI | Best-in-class playback polish & eyes-free controls | Smart rewind with configurable max interval, Volume Boost, Button-Free gesture mode (with edge exclusion), chapter-vs-book remaining time toggle, download integrity validation, Hardcover sync, App Intents/Siri (Phase 2) |
| **Absorb** | Flutter / Dart | Most feature-complete modern ABS client (direct peer to AudioStream) | Pure `SyncLogic` conflict rules + exponential backoff, configurable auto-rewind curve + chapter barrier, Car Mode + screen wake lock, bookmark audio preview, audio clip export, Web/device EQ + loudness leveling, missing/upcoming series books, dark-mode-safe cover tinting, per-book speed, notes, queue auto-download |

### AudioStream Current Baseline (Already Implemented)
To avoid duplicating existing work, this analysis accounts for what AudioStream already has:
- Unified ABS + Spokarr catalog search, edition grouping/ranking (`GraphicAudio > Unabridged > USA > Newest`), and stateless `GrabJob` SSE orchestration.
- Home feed (Continue Listening + recommendation/discover rows), Browse tab (genre chips, paginated search/category feeds), Author & Series collection views, Saved tab (bookmarked books + unstarted grabs).
- Full-screen Now Playing sheet with ambient cover accent, chapter + book scrubbers, chapter drawer, ABS-synced bookmarks (create/list/delete), reorderable play queue with auto-series enqueue & near-end pre-grab, speed (`0.5x–3x`), sleep timer (`15/30/45/60m` + End of Chapter), MediaSession API controls.
- PWA Service Worker shell/audio caching, IndexedDB/Cache Storage offline downloads, offline mutation queue & reconnect sync, Dark/Light themes, cross-device synced `UserPreferences` in SQLite.

---

## Part 1: Concrete Fixes & Reliability Upgrades (High Priority)

These are real bugs, architectural gaps, or production edge cases in AudioStream's current code that one or more of the 7 analyzed repos explicitly solved.

### 1. Fix Broken 15-Second Periodic Sync Timer & Inaccurate `timeListened`
- **AudioStream gap:** In `web/src/components/AudioPlayer.tsx` (`useEffect` around lines 390–397), the 15s `setInterval` has `[playing, globalTime]` in its dependency array. Because `globalTime` changes on every `timeupdate` (~4×/sec), React clears and recreates the interval continuously, meaning periodic sync during uninterrupted listening can fail to fire until pause or seek. Additionally, `syncProgress()` computes `timeListened` from wall-clock time since `lastSyncTimeRef` even across stalls, buffering, or pauses.
- **Borrowed from:**
  - **ListenUp** (PRs `#1687`, `#1719`): Tracks actual played audio spans only; excludes stalls, buffering, and silence so inflated `timeListened` is never logged.
  - **VoicePlus** (v1.23): Periodic 30s checkpoints that flush cleanly on teardown/tab-close (`visibilitychange` / `pagehide` / `navigator.sendBeacon`).
  - **Absorb** (v1.12.1-304): Uses adaptive sync cadence — e.g., 15–30s on Wi-Fi, 60s on cellular (`navigator.connection?.type`) so mobile radios can sleep.
- **Action for AudioStream:** Store `globalTime` in a `ref` so the `setInterval` depends only on `[playing, session.sessionId]`; accumulate `listenedSeconds` strictly from playing `timeupdate` deltas (clamped to avoid seek jumps); add `visibilitychange`/`pagehide` flush.

### 2. Fix Service Worker Memory Spike on Offline Range Requests & Download Streaming
- **AudioStream gap:**
  - `web/public/sw.js` line 37 calls `await cachedResponse.arrayBuffer()` on **every** HTTP `Range` request for offline audio. For a 500 MB–1.5 GB `.m4b`, this allocates the entire file into Service Worker heap memory repeatedly and can crash mobile Safari/Chrome.
  - `web/src/offline/downloadManager.ts` lines 45–58 calls `await res.blob()` (no byte-level progress on single-file `.m4b`s; jumps from 5% to 95%), does not verify downloaded byte count against `Content-Length`, leaves partial tracks in Cache Storage if track *N* fails, and never calls `navigator.storage.persist()`.
- **Borrowed from:**
  - **BookPlayer** (v5.21.1): Explicit file size validation on completed downloads to catch truncated files.
  - **ListenUp** (PRs `#1725`, `#1760`): Honest byte tracking, orphan transfer cleanup, and validator/ETag checks for resumable downloads.
- **Action for AudioStream:**
  - In `sw.js`, replace `cachedResponse.arrayBuffer()` with `const blob = await cachedResponse.blob(); const sliced = blob.slice(start, end + 1);` (disk-backed slice without full RAM copy).
  - In `downloadManager.ts`, stream `res.body.getReader()` to report true byte-level progress, verify `receivedBytes === contentLength` when `Content-Length` is present, roll back partial cache entries on error/cancel, and call `navigator.storage?.persist?.()` on first download.

### 3. Stop Leaking Live ABS Playback Sessions on Downloads & Close Sessions Cleanly
- **AudioStream gap:** `server/src/routes/player.ts` (`GET /api/player/:itemId/download-session`) calls `abs.startPlayback()`, which creates an open live listening session in Audiobookshelf every time a user downloads a book, and AudioStream never calls `POST /api/session/:id/close` when a user closes the player or switches books.
- **Borrowed from:** **Audiobookshelf** (`SessionController.js` & `LibraryItemController.js`).
- **Action for AudioStream:**
  - For downloads, build the track manifest from `GET /api/items/:id?expanded=1` (audio files + chapters + current progress) instead of opening a playback session.
  - Add `POST /api/player/session/:sessionId/close` calling ABS `POST /api/session/:id/close` when closing the player or starting a different book, and check `res.ok` in `abs.syncSession()`.

### 4. Upgrade ABS Auth to v2.26+ Refresh Tokens & Survive Transient Network Blips
- **AudioStream gap:** `server/src/clients/abs.ts` (`login()`) reads the legacy static `data.user.token`. ABS v2.26–v2.38 introduced rotating short-lived access tokens + refresh tokens (`x-return-tokens: true` header on `/login` and `/auth/refresh`) with a 10-minute grace period. Also, transient 5xx/network hiccups should not log the user out.
- **Borrowed from:**
  - **Audiobookshelf** (v2.26, v2.35 `#5004`, v2.36 `#5376`): New token refresh protocol & refresh grace period.
  - **Audiobookshelf-app** (`#1908`) & **Absorb** (`#501`, v1.15.1-311): Never clear local auth state on transient/timeout refresh errors; retry on next online check.
- **Action for AudioStream:** Support ABS `accessToken` + `refreshToken` (falling back gracefully to legacy `user.token` for older servers), refresh transparently inside the Fastify BFF on `401` with single-flight locking, and only invalidate the session cookie on explicit auth rejection (`401`/`403` from `/auth/refresh`).

### 5. Sanitize Book Synopsis HTML (`dangerouslySetInnerHTML`)
- **AudioStream gap:** `web/src/components/BookDetailModal.tsx` line 460 renders `book.summary` directly via `dangerouslySetInnerHTML={{ __html: book.summary }}` without sanitization.
- **Borrowed from:**
  - **Audiobookshelf** (v2.35, v2.38): Explicitly sanitizes book & podcast HTML descriptions sourced from external metadata/file tags.
  - **Audiobookshelf-app** (v0.12): Switched marquee title rendering to `textContent` to prevent HTML injection.
- **Action for AudioStream:** Sanitize `book.summary` with `DOMPurify` (or a strict allowlist renderer for `<p>`, `<br>`, `<b>`, `<i>`, `<em>`, `<strong>`, `<ul>`, `<li>`) before rendering.

### 6. Conflict-Safe Offline & Cross-Device Progress Sync (`SyncLogic`)
- **AudioStream gap:** `web/src/offline/syncManager.ts` unconditionally pushes queued `playback_progress` mutations on reconnect without comparing server progress or timestamps, has no exponential backoff retry loop, and doesn't check for a newer server position when resuming a cached/paused book.
- **Borrowed from:**
  - **Absorb** (`lib/services/sync_logic.dart`, v1.12.1-305 `#438`):
    - Pure unit-tested conflict rules: `localAheadSafetySeconds = 30.0` (if local is >30s ahead of server, never discard real offline listening), `cachedStartSeekThresholdSeconds = 5.0` (on resume, adopt server position only if server timestamp is newer and >5s ahead).
    - Exponential backoff schedule (`250ms → 5s → 10s → 20s → 40s → 80s → 160s → 300s`).
    - Checking server for a newer position before resuming from pause/headphones.
  - **Audiobookshelf** (`MeController.js`): `PATCH /api/me/progress/batch/update` for atomic multi-item offline sync instead of N sequential requests.
  - **ListenUp** (`SupersededPositionWrite.kt`, PR `#1770`): Log device-vs-server clock skew when a position write is superseded, and never let a catch-up fetch overwrite a position written during catch-up.
- **Action for AudioStream:** Port Absorb's pure `shouldPullServer` / `shouldAdoptServerAtCachedStart` + exponential backoff into `web/src/offline/syncManager.ts`, and use ABS's batch progress endpoint where appropriate.

### 7. Restart Finished Books from 0:00 & Auto-Finish in Closing Credits
- **AudioStream gap:** Opening a finished book (where `currentTime ≈ duration`) starts at the end and immediately triggers `onEnded` or leaves the user stuck at 99.9%. Conversely, stopping a book during its final closing credits/outro leaves it cluttering "Continue Listening" at 99%.
- **Borrowed from:**
  - **Audiobookshelf-app** (`#1947`) & **AudioAnchor** (v2.7.0): Pressing Play on a finished item automatically restarts playback from `0:00`.
  - **ListenUp** (PR `#1740`): Unified finish rule across platforms — stopping within the closing credits (e.g., final chapter titled Credits/Outro or last ~1–2% / <60s remaining) automatically marks the book finished and removes it from Continue Listening.
- **Action for AudioStream:** In `AudioPlayer.tsx`, if `session.currentTime >= session.duration - 2` (or book is marked `isFinished`), initialize at `0`; add a configurable "Auto-finish near end / in closing credits" threshold (e.g., last 60s or 99%).

### 8. Fix End-of-Chapter Sleep Timer Surviving Skips & Millisecond Seek Precision
- **AudioStream gap:** `AudioPlayer.tsx` checks `nextGlobal >= activeChapter.end - 0.5` against the *live* `activeChapter`, so skipping backward or nudging forward can behave unpredictably, and `AudioPlayer.tsx` floors bookmark/seek timestamps to whole seconds (`Math.floor`).
- **Borrowed from:**
  - **ListenUp** (PR `#1740`) & **Audiobookshelf-app** (`SleepTimerManager.kt`): Latch the target `chapterEndTime` when the timer is enabled (or recalculate cleanly when user skips to a different chapter) so an end-of-chapter timer survives skip-back/forward cleanly.
  - **Audiobookshelf-app** (`#1848`): Seek to millisecond/fractional precision rather than flooring to whole seconds (fixes off-by-one chapter boundary skips where a chapter starts at e.g. `123.6s`).
- **Action for AudioStream:** Latch target chapter end timestamp (with an option for `N` chapters) and preserve fractional seconds when seeking to chapter starts.

### 9. Stream Recovery, "Reconnecting" Banner & Half-Open SSE Watchdog
- **AudioStream gap:** If an audio stream stalls or drops on cellular handoff, `<audio>` fails silently without retry or user feedback. Similarly, GrabJob `EventSource` streams (`server/src/routes/jobs.ts`) have no client-side heartbeat/idle watchdog for silent half-open TCP drops behind proxies/NAT.
- **Borrowed from:**
  - **ListenUp** (`ReconnectPolicy.kt`, PRs `#1638`, `#1639`, `#1726`): 25s server heartbeat + 75s client idle watchdog (`3×` heartbeat) to catch dead half-open streams; brief network blips show a calm **Reconnecting…** pill and auto-retry with backoff before surfacing a hard error with a **Try again** button.
  - **Absorb** (`playback_error_policy.dart`, `#488`, v1.12.1-304): Single missed server ping does not flip the app to offline mode immediately (probes once more); stream source errors automatically retry once from the last known position instead of requiring multiple Play taps.
- **Action for AudioStream:** Add an `<audio onError / onStalled>` recovery handler (retry with current offset + `Reconnecting…` indicator + actionable Retry button); emit periodic SSE comment heartbeats (`: keepalive\n\n`) every 20–25s in `routes/jobs.ts` with a 60–75s client watchdog.

### 10. Fix Ambient Cover Color Extraction for Dark/Light Mode & Warm Covers
- **AudioStream gap:** `web/src/ambientColor.ts` computes a single weighted RGB average across all non-gray pixels. Multi-hue covers wash out to muddy brown/gray, and warm brown/tan covers or overly dark/bright averages lose contrast in dark or light theme.
- **Borrowed from:**
  - **Absorb** (`lib/widgets/tints.dart`, v1.15.1-311 / v1.15.1-312): Quantized/dominant palette extraction with HSL/OKLCH hue & lightness clamping so brown/tan covers don't shift purple/pink in dark mode, plus an optional "True cover colors" vs calm solid tint mode and guaranteed foreground contrast.
  - **BookPlayer** (`Sweetercolor`): Contrast-aware accent derivation.
- **Action for AudioStream:** Upgrade `extractAmbientAccentFromPixels` to bucket pixels by hue (pick the most prominent vibrant cluster rather than averaging opposite hues together) and clamp HSL saturation/lightness separately for Dark mode vs Light mode to ensure WCAG AA legibility.

### 11. Adopt ABS v2.36+ Lightweight Endpoints & HLS Transcode Fallback
- **AudioStream gap:**
  - `server/src/clients/abs.ts` calls `GET /api/me` (which returns the full user payload, all progress, all bookmarks) just to read bookmarks (`listBookmarks`) or progress (`getMeProgress`).
  - `startPlayback()` only handles direct `audioTracks` and ignores `hls` / transcoded playback when a browser cannot decode an exotic codec (e.g., certain AC3/WMA/xHE-AAC/OGG files on iOS Safari).
- **Borrowed from:**
  - **Audiobookshelf** (v2.36 `#5363`, `HlsRouter.js`): Dedicated `GET /api/me/progress`, `GET /api/me/bookmarks/:libraryItemId`, and server-side HLS transcoding fallback.
  - **ListenUp** (`app/webApp` using `hls.js`, PR `#1754`): Falls back to `hls.js` (or native Safari HLS) when the browser can't decode a direct file, and shows a clear message if neither direct play nor transcode is available instead of spinning forever.
- **Action for AudioStream:** Use `/api/me/bookmarks/:libraryItemId` and `/api/me/progress` (with fallback to `/api/me` for older ABS instances), and wire `hls.js` fallback in `AudioPlayer.tsx` when ABS returns an HLS stream URL or when `<audio>` reports `MEDIA_ERR_SRC_NOT_SUPPORTED`.

---

## Part 2: High-Impact Playback & Listening Experience Improvements (PWA)

These features directly improve the day-to-day listening experience and can all be built cleanly in the current React PWA + Fastify BFF.

### 1. Smart Auto-Rewind on Resume
- **Why:** Listeners constantly lose the thread of a sentence after pausing for a phone call, stepping out of the car, or coming back hours later.
- **Borrowed from:**
  - **Absorb** (`AutoRewindSettings` in `lib/services/player_settings.dart`, v1.15.1-312): Configurable `enabled`, `minRewind` (default 1s), `maxRewind` (default 30s), `activationDelay` (minimum pause duration before rewinding), `chapterBarrier` (never rewind across the start of the current chapter), `sessionStartRewind`, and **crucially: suppress auto-rewind if the user manually scrubbed or jumped chapters while paused**.
  - **BookPlayer** (`SmartRewindSectionView.swift`): Scales rewind smoothly by pause duration up to a configurable cap (2s–300s).
  - **VoicePlus**: Integrated into playback settings + listening log awareness.
- **How to add to AudioStream:** Record `pausedAtMs` and `manualSeekWhilePaused` in `AudioPlayer.tsx`; compute `rewindSec = clamp(curve(pauseDuration), min, max)` respecting current chapter start; persist settings in `UserPreferences`.

### 2. Upgraded Sleep Timer Suite
- **Why:** Sleep timer is the #1 bedtime audiobook feature; AudioStream currently only has a hard pause on 4 fixed durations or single chapter end.
- **Borrowed from:**
  - **AudioAnchor** (`SleepTimer.java`, v2.7.1): Smooth **audio fade-out** over the final *N* seconds (e.g., 15–30s) before pausing + restoring volume to `1.0` after pause; **shake-to-reset** with vibration feedback; **customizable quick-preset buttons** (up to 6).
  - **VoicePlus** (`AutoEnableSleepTimer.kt`) & **Absorb** (`sleep_timer_service.dart`): **Auto-sleep schedule window** (e.g., automatically arm a 30m timer whenever playback starts between 22:00 and 06:00); **multi-chapter countdown** ("End of chapter", "2 chapters", "3 chapters"); **reset timer on user interaction**; **visual countdown fill bar** on the player; **optional sleep-rewind** (rewind 15–60s when the sleep timer fires so you don't lose the minutes you drifted off); optional gentle chime (`SleepTimerManager.kt` in **ABS-app**).
- **How to add to AudioStream:** Implement volume ramp via `<audio>.volume` (or Web Audio `GainNode` for iOS Safari where `audio.volume` is read-only!), add `DeviceMotionEvent` shake listener (opt-in with iOS permission prompt), add bedtime schedule fields to `UserPreferences`, and add quick `+5m` / `+15m` extend buttons when the timer is active.

### 3. Speed-Adjusted (Wall-Clock) Remaining Time & Chapter List Durations
- **Why:** At `1.75x` speed, a "2h 00m left" label actually takes `1h 08m` of real time — showing raw audio duration misleads commuters and bedtime listeners.
- **Borrowed from:**
  - **VoicePlus** (v1.23 `#6`): Library & player remaining time shows actual wall-clock time at the book's playback speed.
  - **BookPlayer** (v5.21.0): Toggleable player display modes — chapter time vs total book remaining time simultaneously.
  - **Audiobookshelf-app** (`#1683`, `#1685`): Shows individual chapter durations alongside start timestamps in both the player Chapters drawer and Book Detail page.
- **How to add to AudioStream:** Divide displayed remaining times by `speed` (with a toggle in Settings: "Adjust remaining time for playback speed", default ON); display chapter duration (e.g., `18m`) next to each chapter in `AudioPlayer.tsx` and optionally preview the chapter list in `BookDetailModal.tsx` for owned books.

### 4. Per-Book Playback Speed Memory & Fine `−` / `+` Controls
- **Why:** Different narrators speak at wildly different cadences (and GraphicAudio dramatizations are usually listened to at `1.0x`–`1.2x` while single-narrator non-fiction may be `1.75x`–`2.0x`).
- **Borrowed from:**
  - **Absorb** (`player_settings.dart`): Per-book speed memory (overrides global default speed when that book opens).
  - **AudioAnchor** (v2.3.1) & **BookPlayer** (`PlayerControlsSpeedSectionView.swift`): Dedicated `−` / `+` (`0.05x`) stepper buttons alongside presets & slider for easy thumb adjustment.
- **How to add to AudioStream:** Store optional `bookSpeeds: Record<libraryItemId, number>` in SQLite (`user_book_settings`) + offline snapshot; add `−0.05x` / `+0.05x` buttons in the Speed picker and an option to "Remember speed for this book".

### 5. Web Audio DSP: Volume Boost, Loudness Leveling & Voice EQ
- **Why:** Older or poorly mastered audiobooks are often far too quiet in cars, planes, or noisy gyms, even at 100% system volume.
- **Borrowed from:**
  - **BookPlayer** (`BoostVolumeSectionView.swift`): One-tap Volume Boost toggle.
  - **VoicePlus** (v1.29): Option to remember volume boost globally or per book.
  - **Absorb** (`equalizer_service.dart`, v1.12.1-304): Loudness leveling (auto-levels quiet books rather than clipping loud ones), multi-band EQ with presets (e.g., Voice Clarity / Reduce Bass / Treble Boost), and optional pitch adjustment.
- **How to add to AudioStream:** Route `<audio>` through a lazy Web Audio API chain (`MediaElementAudioSourceNode` → `BiquadFilterNode` 3–5 band EQ → `DynamicsCompressorNode` loudness leveler → `GainNode` boost up to +12 dB → `destination`) enabled only when the user turns on Boost/EQ (keeping zero overhead when off, and guarding CORS headers on `/api/player/stream`).

### 6. Car Mode & Eyes-Free Gesture Mode (+ Screen Wake Lock)
- **Why:** PWAs cannot run inside native Android Auto/CarPlay dashboards, so a dedicated in-app driving / eyes-free mode is a massive quality-of-life win for phone-mount users.
- **Borrowed from:**
  - **Absorb** (`lib/screens/car_mode_screen.dart` & `lib/services/screen_wake.dart`): Dedicated high-contrast, huge-target **Car Mode** (giant Play/Pause, big Skip Back/Forward, Chapter Jump, Quick Bookmark, Sleep/Speed readout) paired with screen wake-lock.
  - **BookPlayer** (`BookPlayer/Player/Views/ButtonFree/ButtonFreeView.swift`): **Button-Free Gesture Mode** — tap anywhere to play/pause, swipe left/right to rewind/forward (with `12px` edge exclusion so it doesn't fight OS back-swipe!), swipe vertically to drop a bookmark, with large transient action toast + screen stay-awake.
- **How to add to AudioStream:** Add a Car / Gesture Mode toggle button in the Now Playing header, using the standard Web **Screen Wake Lock API** (`navigator.wakeLock.request('screen')`) while open.

### 7. Upgraded Bookmarks (Edit, Quick-Add, Audio Preview) & Per-Book Notes
- **Why:** Currently AudioStream only supports creating (via form) and deleting bookmarks.
- **Borrowed from:**
  - **Audiobookshelf** (`MeController.js`): Already supports `PATCH /api/me/item/:id/bookmark` to rename/edit existing bookmarks!
  - **VoicePlus** (v1.25, v1.28): Compact bookmarks displaying **chapter name + time into chapter** (not just raw `04:22:15` book offset), plus a 1-tap "Quick Bookmark" button.
  - **Absorb** (`bookmark_preview_player.dart` & `notes_service.dart`): **Bookmark audio preview** (play 5–10s snippet at a bookmark without losing your current listening position!) and free-form **per-book notes** (stored in AudioStream SQLite).
- **How to add to AudioStream:** Wire ABS `updateBookmark` endpoint, show chapter context on each bookmark row, add 1-tap bookmarking, add a preview button that plays a temporary secondary `<audio>` slice, and add a Notes tab/section in `BookDetailModal` & Now Playing.

### 8. Full MediaSession (`seekto`), Desktop Keyboard Shortcuts & Wide-Screen Split Player
- **Why:** Users on desktop/iPad/foldables or using lock-screen scrubbers expect rich native-feeling controls.
- **Borrowed from:**
  - **ListenUp** (PRs `#1663`, `#1665`): Wide-screen Now Playing puts the Chapters list side-by-side (auto-scrolled & centered on the current chapter); comprehensive keyboard shortcuts (`Space` play/pause, `←`/`→` skip, `[`/`]` speed, `Shift+←`/`→` prev/next chapter, `B` bookmark, `M` mute).
  - **Audiobookshelf-app** (`#1861`): Dedicated landscape Now Playing layout.
- **How to add to AudioStream:** Register `navigator.mediaSession.setActionHandler('seekto', ...)` so lock-screen/control-center scrubbing works; add global player keyboard shortcuts (disabled when focus is inside `<input>`/`<textarea>`); add a responsive `lg:grid-cols-2` Now Playing layout with live chapters/queue panel on tablets & desktop.

### 9. Multi-Part Dividers & Audio Clip Export
- **Borrowed from:**
  - **ListenUp** (PRs `#1681`, `#1698`): Displays clear **Part dividers** over chapters and in Book Detail — an ideal fit for AudioStream's multi-part GraphicAudio editions!
  - **Absorb** (`clip_editor_controller.dart`, `clip_export_service.dart`): Export a 15–60s audio clip around the current position (BFF can slice cleanly with `ffmpeg -ss ... -t ... -c copy` or client-side range fetch for sharing favorite quotes).

---

## Part 3: Library, Discovery, Sync & Personalization Features

### 1. Real-Time Sync via Audiobookshelf Socket.IO Bridge
- **Why:** If a user listens on another device (or finishes a GrabJob import), AudioStream currently waits for a manual reload/tab switch.
- **Borrowed from:** **Audiobookshelf**, **Absorb** (`socket_service.dart`), **ListenUp** (`RpcSyncStreamClient.kt`).
- **How to add to AudioStream:** Connect the Fastify BFF to ABS's Socket.IO feed (per-user or shared with access filtering) and forward `user_item_progress_updated`, `item_added`, and `item_updated` events to the browser over a single lightweight SSE channel. Benefits: instant multi-device progress sync (even updating the open player like ABS-app `#1864`), instant Home feed refresh, and faster GrabJob `ready` detection without polling!

### 2. Listening Statistics, Session History & Year in Review
- **Why:** Audiobook fans love seeing hours listened, streaks, finish dates, and yearly summaries — and **Audiobookshelf already calculates and exposes the backend data!**
- **Borrowed from:**
  - **Audiobookshelf** (`MeController.js`): Built-in `GET /api/me/listening-stats`, `GET /api/me/stats/year/:year`, `GET /api/me/listening-sessions`, `GET /api/me/item/listening-sessions/:id`.
  - **VoicePlus** (v1.26, v1.30): Listening log with chapter positions, finish dates, relisten counts, daily activity chart, and personal records (longest day/streak).
  - **Audiobookshelf-app** (`#1732`): Streak logic that doesn't break "Days in a row" before you've listened today (counts yesterday as active until midnight).
  - **Absorb** (`stats_screen.dart`, `book_stats_sheet.dart`): Stats view with Year in Review + per-book stats sheet + toggle to hide Stats tab if unwanted.
- **How to add to AudioStream:** Proxy ABS's `/api/me/listening-stats`, `/api/me/stats/year/:year`, and `/api/me/listening-sessions` through `/api/stats/*` and add a clean Stats modal/section accessible from Settings or Home.

### 3. Missing / Upcoming Series Books & Bulk Series Request
- **Why:** AudioStream already shines at unified ABS + Spokarr series views (`CatalogCollectionView`). Extending this to bulk requests and upcoming releases is a natural superpower.
- **Borrowed from:**
  - **Absorb** (`upcoming_releases_service.dart`, `audible_series_sheet.dart`, v1.15.1-313): Discovers unreleased / missing books in series you've listened to via Audible's catalog, surfaces an "Upcoming Releases" feed, and lets you **multi-select missing books in a series to request/grab all at once**.
- **How to add to AudioStream:** Add a **"Grab All Missing"** action on `CatalogCollectionView` (series view) that queues Spokarr grabs sequentially, and add an **"Upcoming in Your Series"** discover row on Home/Browse filtering Spokarr/Audible series results where `releaseDate > today`.

### 4. "Hide from Continue Listening", Custom Shelves/Collections & Pinning
- **Why:** Users sample books they decide to drop, and they want to organize favorites without cluttering "Saved".
- **Borrowed from:**
  - **Audiobookshelf** (`MeController.js`): `GET /api/me/progress/:id/remove-from-continue-listening` and `remove-series-from-continue-listening` + ABS Collections & Playlists.
  - **VoicePlus** (v1.29–1.31): Personal custom shelves, visual series stacks (showing next book cover behind), and drag-to-arrange ordering.
  - **AudioAnchor** (v2.6.0, `NaturalOrderComparator.java`): Long-press to **pin** favorite books to the top + **natural sort order** (`Book 2` before `Book 10`, `Chapter 2` before `Chapter 10`).
- **How to add to AudioStream:** Add a "Remove from Continue Listening" button in `BookDetailModal` (and long-press/card menu) backed by ABS's endpoint; expose ABS Collections/Playlists or lightweight user shelves in Saved; adopt natural sorting for chapters and series sequences.

### 5. Library Filtering, Sorting & Layout Density Controls
- **Why:** As a user's owned library and Saved tab grow, flat lists become hard to navigate.
- **Borrowed from:**
  - **Absorb**, **VoicePlus** (v1.31), **BookPlayer** (v5.20–6.0), **AudioAnchor** (v2.6.0), **ListenUp** (`#1623`, `#1651`):
    - Status filter chips: `All`, `In Progress`, `Unstarted`, `Finished`, `Downloaded`, `In Library` vs `On Demand`.
    - Sort modes (persisted per view, with reverse toggle): `Last Played`, `Recently Added`, `Title`, `Author`, `Progress %`, `Duration`.
    - Layout toggle: `Grid` (2-col / 3-col covers) vs `List` (compact rows with progress bar + remaining time).
    - Clickable genre/tag chips on Book Detail that jump straight into a filtered Browse view (Absorb v1.12.1-304).
- **How to add to AudioStream:** Add sticky sort/filter pills to `SavedView`, `CatalogCollectionView`, and an optional "My Library" filter in Browse; wire `genres` in `BookDetailModal.tsx` (currently plain `<span>`s) as clickable category filters.

### 6. Auto-Download Next Book in Queue & Smart Offline Cleanup
- **Why:** AudioStream already pre-grabs the next book in the queue on the server (`onNearEnd` at 90% / 15m left). Extending that same trigger to offline browser caching makes flights/commutes seamless!
- **Borrowed from:**
  - **Absorb** (`queue_download_policy.dart`, v1.12.1-304): Automatically downloads the next book in the queue (Wi-Fi only option), even if previously deleted, plus optional auto-delete download after marking finished.
- **How to add to AudioStream:** Add toggles in Settings: "Auto-download next queued book on Wi-Fi" and "Remove offline copy when finished", triggered alongside `onNearEnd` / `onBookEnded`.

### 7. Personal Star Ratings, Series Character Notes & Optional Hardcover Sync
- **Borrowed from:**
  - **VoicePlus** (v1.30–1.31): Personal 1–5★ book ratings shown on library cards & stats, plus **series-shared character lists** (super useful for epic fantasy/sci-fi series like Stormlight Archive or Malazan where listeners forget who a character is between books!).
  - **BookPlayer** (`BookPlayer/Hardcover/`) & **ListenUp** (`#1618`, `#1676`): Optional Hardcover.app API token integration to automatically sync reading status, progress, and ratings.
- **How to add to AudioStream:** Add lightweight `rating` and `series_notes` (character glossary) tables in AudioStream's SQLite store; optionally add a server-side Hardcover GraphQL sync plugin later.

### 8. Settings, Account Security, Theme Polish & Diagnostics
- **Borrowed from:**
  - **AudioAnchor** (v2.3.3): **System Theme** option (`dark` | `light` | `system` following `prefers-color-scheme`) in addition to manual Dark/Light.
  - **Audiobookshelf** (v2.36 `#5395`, `#5400`, `#5089`):
    - Add `autoComplete="username"` and `autoComplete="current-password"` to `LoginView.tsx` for password managers / passkeys.
    - Expose ABS's `GET /api/me/sessions`, `DELETE /api/me/sessions/:id`, and `POST /logout?allDevices=1` in Settings so users can view and revoke active sessions.
    - Optional OIDC/SSO login button if configured on the upstream ABS server (**Absorb** `oidc_service.dart`, **BookPlayer** v5.22).
  - **VoicePlus** (v1.23, v1.28) & **Absorb** (`backup_service.dart`, `settings_search_index.dart`):
    - **Customizable Now Playing quick actions** (let users pick which 3–4 shortcuts appear in the player bar).
    - **Export / Import JSON backup** of AudioStream preferences, saved list, play queue, notes, and ratings.
  - **Audiobookshelf-app** (`#1679`) & **ListenUp** (`#1608`): In-app **Diagnostics / Sync Log** viewer & "Copy debug info" button in Settings (replaces ad-hoc `/api/debug/telemetry` calls in `App.tsx` with clean opt-in local ring-buffer diagnostics).

---

## Part 4: Phase 2 Borrowing List (When Wrapping with Capacitor)

`PROPOSAL.md` explicitly scopes an Android/iOS **Capacitor** wrapper for Phase 2. These capabilities from the native repos should be planned specifically for Phase 2 (not forced into the PWA):

1. **Native Audio Engine & Interruption/Bluetooth Reliability** *(ABS-app, ListenUp `#1682`/`#1744`/`#1785`, Absorb `#438`, VoicePlus v1.23.1)*
   - Use Media3/ExoPlayer (Android) & AVFoundation (iOS) via Capacitor plugin (following `advplyr/audiobookshelf-app`'s `AbsAudioPlayer` architecture).
   - Explicitly handle: declined call must not auto-resume playback; car Bluetooth disconnect mutes/pauses instead of closing session; taking out earbuds doesn't emit spurious next-track skips; headphone play button checks server for a newer position first; recover cleanly from iOS `mediaServicesWereResetNotification`.
2. **True Background Resumable File Downloads** *(ABS-app `#1937`, ListenUp `#1725`/`#1736`/`#1738`)*
   - Download `.m4b`/tracks to app filesystem via native background download managers (`WorkManager` / `URLSession` background config) with HTTP `Range` + `ETag` resume and pause/cancel notification controls.
3. **Android Auto & Apple CarPlay** *(ABS-app `BrowseTree.kt`, Absorb, ListenUp, BookPlayer)*
   - Expose Continue Listening, Queue, Saved, and Downloaded books to car head units with chapter navigation.
4. **Home Screen Widgets & Voice Shortcuts (Siri / App Intents)** *(BookPlayer `AppIntents/`, AudioAnchor small/medium/large widgets, Absorb)*
   - Resume widget (cover + title + play/pause + skip + bookmark) and voice intents ("Play *Book* in AudioStream", "Set sleep timer to end of chapter").
5. **Chromecast & AirPlay** *(ABS-app `CastManager.kt`, Absorb `cast_relay.dart`)*
   - Cast directly to Google Cast / AirPlay speakers, with sleep timer fade-out and device volume control working while casting.
6. **Optional Companion Ebook / Read-Along Viewer** *(ABS, ListenUp, Absorb)*
   - Only if your ABS library contains companion PDFs/EPUBs or Storyteller EPUB3 read-along files.
7. **Optional Household Activity Feed** *(ListenUp)*
   - If multiple family/friends share your ABS server, an opt-in "What others are listening to" row or shared reading-progress markers.

---

## Part 5: Prioritized Implementation Roadmap for AudioStream

| Priority | Item | Primary Source Repo(s) | Effort | AudioStream Touchpoints |
| --- | --- | --- | --- | --- |
| **P0 — Fix Now** | Fix 15s periodic sync `useEffect` bug + accurate `timeListened` + `pagehide` flush | ListenUp, VoicePlus, Absorb | Small | `web/src/components/AudioPlayer.tsx` |
| **P0 — Fix Now** | Fix `sw.js` `arrayBuffer()` → `blob.slice()` + streaming/validated downloads + `storage.persist()` | BookPlayer, ListenUp | Small–Med | `web/public/sw.js`, `web/src/offline/downloadManager.ts` |
| **P0 — Fix Now** | Sanitize `book.summary` HTML (`DOMPurify` / safe renderer) | Audiobookshelf, ABS-app | Small | `web/src/components/BookDetailModal.tsx` |
| **P0 — Fix Now** | Stop opening live ABS sessions for downloads; close ABS sessions on stop/switch | Audiobookshelf | Small | `server/src/routes/player.ts`, `server/src/clients/abs.ts` |
| **P0 — Fix Now** | Restart finished books at `0:00` + closing-credits auto-finish rule | ABS-app, AudioAnchor, ListenUp | Small | `web/src/components/AudioPlayer.tsx`, `server/src/routes/progress.ts` |
| **P0 — Fix Now** | ABS v2.26+ access/refresh token support + non-logout on transient network errors | Audiobookshelf, ABS-app, Absorb | Medium | `server/src/clients/abs.ts`, `server/src/routes/auth.ts`, `server/src/lib/cookie.ts` |
| **P1 — High ROI** | Smart Auto-Rewind on resume (pause curve + chapter barrier + no rewind after manual seek) | Absorb, BookPlayer, VoicePlus | Small–Med | `web/src/components/AudioPlayer.tsx`, `shared/src/index.ts`, `SettingsView.tsx` |
| **P1 — High ROI** | Conflict-safe offline sync (`SyncLogic` 30s safety window + backoff + server check on resume) | Absorb, ListenUp, Audiobookshelf | Medium | `web/src/offline/syncManager.ts`, `server/src/clients/abs.ts` |
| **P1 — High ROI** | Upgraded Sleep Timer (fade-out, auto-sleep bedtime window, multi-chapter, survive skips, sleep-rewind, `+5m` extend) | AudioAnchor, VoicePlus, Absorb, ABS-app, ListenUp | Medium | `web/src/components/AudioPlayer.tsx`, `SettingsView.tsx`, `shared/src/index.ts` |
| **P1 — High ROI** | Wall-clock speed-adjusted remaining time + chapter durations + per-book speed memory + `−`/`+` speed buttons | VoicePlus, Absorb, BookPlayer, ABS-app, AudioAnchor | Small–Med | `AudioPlayer.tsx`, `BookDetailModal.tsx`, `server/src/db/` |
| **P1 — High ROI** | Stream error auto-retry + `Reconnecting…` banner + GrabJob SSE heartbeat watchdog | ListenUp, Absorb | Small–Med | `AudioPlayer.tsx`, `server/src/routes/jobs.ts`, `web/src/App.tsx` |
| **P1 — High ROI** | MediaSession `seekto` + keyboard shortcuts + responsive wide-screen split Now Playing | ListenUp, ABS-app | Small–Med | `web/src/components/AudioPlayer.tsx` |
| **P1 — High ROI** | Improve ambient cover color extraction (hue clustering + dark/light contrast clamping) | Absorb, BookPlayer | Small | `web/src/ambientColor.ts` |
| **P1 — High ROI** | HLS transcode fallback (`hls.js`) + lightweight ABS v2.36 `/api/me/*` endpoints + ms seek precision | Audiobookshelf, ListenUp, ABS-app | Medium | `server/src/clients/abs.ts`, `web/src/components/AudioPlayer.tsx` |
| **P2 — Polish & Discovery** | Real-time ABS Socket.IO → BFF SSE sync bridge | Audiobookshelf, Absorb, ListenUp | Medium | `server/src/clients/abs.ts`, new `server/src/routes/events.ts`, `web/src/App.tsx` |
| **P2 — Polish & Discovery** | Listening Stats, Session History & Year in Review (via ABS `/api/me/listening-stats` & `/stats/year/:year`) | Audiobookshelf, Absorb, VoicePlus | Medium | `server/src/clients/abs.ts`, new `web/src/components/StatsView.tsx` |
| **P2 — Polish & Discovery** | Car Mode & Button-Free Gesture Mode + `navigator.wakeLock` | Absorb, BookPlayer | Medium | New `web/src/components/CarModeView.tsx`, `AudioPlayer.tsx` |
| **P2 — Polish & Discovery** | Web Audio Volume Boost, Loudness Leveling & Voice EQ | BookPlayer, Absorb, VoicePlus | Medium | New `web/src/audio/dsp.ts`, `AudioPlayer.tsx` |
| **P2 — Polish & Discovery** | Bookmark edit/rename + chapter-relative timestamps + 1-tap quick bookmark + audio preview + per-book Notes | Audiobookshelf, VoicePlus, Absorb | Medium | `server/src/routes/bookmarks.ts`, `AudioPlayer.tsx`, `BookDetailModal.tsx` |
| **P2 — Polish & Discovery** | Bulk "Grab All Missing in Series" + "Upcoming Releases" discovery row + clickable genre tags | Absorb | Medium | `CatalogCollectionView.tsx`, `BookDetailModal.tsx`, `server/src/services/home-feed.ts` |
| **P2 — Polish & Discovery** | Hide from Continue Listening + library status filters, sticky sorting, Grid/List toggle, pinning & natural sort | Audiobookshelf, VoicePlus, AudioAnchor, BookPlayer, ListenUp | Medium | `SavedView.tsx`, `BrowseView.tsx`, `BookDetailModal.tsx`, `server/src/clients/abs.ts` |
| **P2 — Polish & Discovery** | Auto-download next queued book on Wi-Fi + auto-remove finished downloads | Absorb | Small–Med | `web/src/App.tsx`, `downloadManager.ts`, `SettingsView.tsx` |
| **P2 — Polish & Discovery** | System theme (`prefers-color-scheme`), login `autocomplete`, ABS active sessions management, JSON backup/restore, personal 1–5★ ratings & series character notes | AudioAnchor, Audiobookshelf, VoicePlus, Absorb | Medium | `SettingsView.tsx`, `LoginView.tsx`, `server/src/db/` |
| **P3 — Phase 2 (Capacitor)** | Native audio plugin, resumable background downloads, Android Auto / CarPlay, Widgets, Siri/App Intents, Cast/AirPlay, Hardcover sync, Audio Clip export | ABS-app, Absorb, ListenUp, BookPlayer, AudioAnchor | Large | Phase 2 Capacitor mobile wrapper |
