# AudioStream UI update

December 21, 2026 · [Original audit](ui-audit-2026-12-21.md) · [Player comparisons](research/audiobook-player-ui-benchmarks.md)

![The dark Home screen and light Now Playing screen for the same book](research/ui-implementation-2026-12-21/paired.png)

The screenshots use fictional titles, locally drawn covers and test audio. The two screens show the same recording at 1.25×. Home rounds the remaining time up to the minute. The player shows the countdown in seconds.

## Visual identity

The [shared palette](../web/src/brand.css) pairs gold playback buttons with dark ink. The light theme uses a mist background and a darker amber for accent text. Both themes give success, warning and error states their own foreground colors and text labels. DM Sans labels the controls, Source Serif 4 sets the book titles, and both fonts ship with the app. The [headphones and book mark](../web/public/icon.svg) appears on the listener screens, install icons and missing artwork.

## Changes by audit number

| # | What changed | Example or check |
| --- | --- | --- |
| 01 | Changing recordings switches device status, progress and file actions to the selected recording. Downloads reopens the saved recording. | [Alternate recording](research/ui-implementation-2026-12-21/afterga.png) |
| 02 | Home, Details, Downloads and the player share audio checks. Readiness includes offline launch support. Repair reuses valid audio and preserves an intact ebook. | [Repaired copy after an offline reload](research/ui-implementation-2026-12-21/afterrepair.png) |
| 03 | Details announces failures, disables actions while starting and keeps the selected recording for retry. | [Playback failure and Retry](research/ui-implementation-2026-12-21/playfailure.png) |
| 04 | Home, Browse, Saved, Queue and ebook requests can fail separately. The app retains available results, shows the last successful refresh when known, and offers recovery. | [Section status](../web/src/components/SectionStatus.tsx) |
| 05 | Quick bookmarks capture the current second. Listeners can name them, undo, see pending changes and reconnect. Edits are scoped to the listener and recording. | [Cold offline reload](research/ui-implementation-2026-12-21/coldmarks.png) · [Reconnect tests](../web/src/offline/audioBookmarks.test.ts) |
| 06 | Sort and speed controls wrap. Pages reserve the measured height of persistent playback controls. | Chromium at 320 and 390 pixels with 200% root text |
| 07 | Status text, destructive actions and focus rings use theme colors. | [Light Details](research/ui-implementation-2026-12-21/lightdetail.png) |
| 08 | The reader accounts for the mini-player, safe areas and hidden navigation after rotation. | [Landscape reading](research/ui-implementation-2026-12-21/readwidealong.png) |
| 09 | Play symbols resume directly. The cover and title open Details. Coauthors have individual links. | [Home](research/ui-implementation-2026-12-21/darkhome.png) |
| 10 | Playback, Home and Details use the active speed, saved book speed or account default in that order. Chapter counts appear when available. | [Shared calculations](../web/src/playbackDisplay.ts) |
| 11 | Tab and collection views retain scroll and focus. Reselecting the tab returns to the top. The Home search shortcut focuses the search field. | [Returning to Browse](research/ui-implementation-2026-12-21/filterback.png) |
| 12 | Saved opens on For later. Downloads, Queue and Requests have separate counts. Failed requests link to the affected collection. | [Saved](research/ui-implementation-2026-12-21/darksaved.png) |
| 13 | Search combines a query with library scope, progress, device availability, series, narrator and length. Full catalog appears when acquisition is enabled. | [Filtered search](research/ui-implementation-2026-12-21/filtered.png) |
| 14 | Offline Home prioritizes local copies, labels unavailable titles and links to Downloads. | [Offline Home](research/ui-implementation-2026-12-21/offlinehome.png) |
| 15 | Details puts a recording choice before Play when multiple recordings exist. A single recording gets a compact summary. Progress changes live under More actions. | [Details tests](../web/src/components/BookDetailModal.test.tsx) |
| 16 | Save for later, Request & queue, Request & play and Download to device describe their effects. Details explains paired requests and retains failure messages. | [Book actions](../web/src/components/BookDetailModal.tsx) |
| 17 | Recent places keeps up to 12 jump origins for the open recording. The short Undo remains available. | [Recent places](research/ui-implementation-2026-12-21/places.png) |
| 18 | Verified EPUB and audio pairs offer Read along and Read silently. Home can reopen the latest reader. Unmatched files use ordinary reading and explain estimated positions. | [Matched player](research/ui-implementation-2026-12-21/aligned.png) |
| 19 | Compact search rows include the narrator, format, runtime, status and contributor links. Discovery shelves expand with See all. | [Results](research/ui-implementation-2026-12-21/matched.png) |
| 20 | Series show volume numbers and the first unfinished title with a playback, request or upcoming-release action. | [Series](research/ui-implementation-2026-12-21/series.png) |
| 21 | Queue shows the next title, availability and origin. Edit reveals ordering tools. Listeners can stop after this book and undo clearing the queue. | [Queue](research/ui-implementation-2026-12-21/qview.png) |
| 22 | The mini-player shows the active timer and can extend it by five minutes or a chapter. The timer remembers the last minute value. | [Extended timer](research/ui-implementation-2026-12-21/moretime.png) |
| 23 | The book timeline groups nearby chapter and bookmark marks. Scrubbing previews the destination and cancellation leaves playback unchanged. | [Timeline](../web/src/components/PlaybackTimeline.tsx) |
| 24 | Settings explains account defaults, local speed overrides, storage and sync. The speed sheet can reset a book to the account default. Standalone Home links to the daily goal. | [Settings](../web/src/components/SettingsView.tsx) |
| 25 | Empty Now Playing stays open with Browse books or Open downloads. An empty standalone library offers scan guidance. | [Sign-in options](research/ui-implementation-2026-12-21/signin.png) |
| 26 | Setup links directly to tasks, surfaces scan issues and pending accounts, explains the access default and shows unsaved service settings. | [Owner dashboard](research/ui-implementation-2026-12-21/owner.png) |
| 27 | Android preserves the username and directs focus after failed sign-in. iOS source adds lock-screen artwork and separate skip intervals. | Android debug build passed. iOS and hardware checks remain open. |
| 28 | Desktop offers an optional Chapters or Queue panel. K toggles playback, arrow keys skip and Escape closes the top sheet first. | [Desktop player](research/ui-implementation-2026-12-21/sidepanel.png) |
| 29 | Show passage previews aligned text without seeking. Play from here deliberately seeks to selected words when timing exists. | [Preview](research/ui-implementation-2026-12-21/passagepreview.png) · [Selected text](research/ui-implementation-2026-12-21/selectaudio.png) |
| 30 | More opens a simple player with enlarged play, skip and bookmark targets and a dedicated exit. Control lock remains separate. | [Simple player](research/ui-implementation-2026-12-21/simple.png) |

## Verification and limits

- 169 web tests, 343 server tests and 16 Android unit tests passed. Web and server TypeScript checks and Android debug assembly passed.
- Chromium used the compiled web assets from the rebuilt Docker image and simulated API responses. Across 154 captures, none had horizontal document overflow. All 153 axe scans returned zero violations for the selected WCAG A and AA tags. These checks do not cover every browser, assistive technology or physical text scaling setting.
- Removing a cached track produced an incomplete status. After repair and an offline reload, audio played and the original ebook opened. A named bookmark at 2h 30m survived another offline reload and generated one write across two reconnects.
- The matched reader, passage preview and simplified player are implemented. One-handed use, VoiceOver and TalkBack, interruptions, earbuds and lock-screen behavior still need device testing. The iOS sources have not been compiled on this Linux host.
- The deployed server remains connected to Audiobookshelf. Standalone features such as local scans, daily goals and exact passage timing depend on the installation and matching media. The web release does not install new native binaries.
