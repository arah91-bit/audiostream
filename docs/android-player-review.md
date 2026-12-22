# Android player review

The APK ships the React listener from `web/dist`. Gradle rebuilds the listener before packaging it. The WebView owns navigation and touch controls. The Android service owns the decoder, media session, sleep timer and local progress journal. This review covers the working tree on December 17, 2026, including the existing changes to the reader, downloads and listening clock.

## Standards

| Finding | Change or remaining work |
| --- | --- |
| A reader position could be applied to an older recording. This conflicts with [ADR 0007](adr/0007-standalone-library.md). | Android now receives the selected PlaybackSession. A downloaded recording must match the item, revision, duration, track count, track identifiers and offsets before playback. Older saved positions without a revision still depend on the metadata available at the time they were saved. |
| Android could timestamp a mirrored position as new listening activity, contrary to [ADR 0006](adr/0006-shared-resume-position.md). | The bridge sends a separate mirrored seek with the winning activity time. An explicit read-along jump can start before a first reading checkpoint exists. |
| A newer remote rewind could update storage while a paused player kept its old position. | After uploading a pending checkpoint, the service checks that the listener, recording, player instance and activity time are unchanged before applying the winner to a paused player. |
| A long offline session grows the journal rewritten at each checkpoint in `ListenerLibrary.record`. | **Open.** Measure write latency over a multi-hour offline session on a lower-end phone. If writes cause dropped frames, move durable appends to an ordered background writer and verify process-death recovery before replacing synchronous commits. |

## Spec

| Listener experience | Outcome |
| --- | --- |
| One Play tap could create two server sessions. | The APK uses the web listener's authorized session. Only the native player fetches audio on Android. |
| Recreating the activity could reset speed, cancel a timer or reopen the book. | The player reattaches to the service. Tapping the media card opens Now Playing. Stop clears the mini-player and notification. |
| Android lacked the web player's configurable media skips and online reader entry point. | Skip intervals reach the media session and notification. Ready paired ebooks appear in Now Playing, details and Saved when connected. Downloaded copies remain available offline. |
| Back could hide a whole screen while a panel was still open. | Back closes the active panel first. Minimize keeps playback available. More playback options includes a separate Stop action. |
| Scrubbing could recreate the decoder for every movement. | Both timelines preview during a drag, commit on release and discard canceled drags. Within a prepared track the service reuses its decoder and byte-range cache. A jump of at least five seconds offers Undo for eight seconds. |
| Seeking from one audio file into another could leave the browser paused. | The browser preserves the listener's play or pause choice while loading the destination file. Both cases have regression tests. |
| Navigating a long book and saving a passage took extra attention. | Chapter search accepts a title or number. Opening Bookmarks captures the position before typing. The mini-player now supports both skip directions. |

## Verification

All 134 web tests and 10 Android unit tests passed. TypeScript checks and the debug build passed. Android lint reported 11 warnings and no errors. The APK signature verified, and the bundled listener files matched the tested web build byte for byte.

Chromium played a two-file test book through a seek into the second file. A separate touch test with a simulated Android bridge checked the session count, seek and undo, speed, sleep timer, Back, mini-player, reader and Stop. Portrait and landscape layouts were checked with synthetic books.

**Device verification remains open.** An earlier debug build paired and signed in on a software-only Android API 36 x86_64 emulator. The app crashed during WebView construction before the player loaded. A second launch also ended in a native crash. Android System UI hung and Bluetooth crashed on the same emulator. The cause is unresolved. Repeat startup and playback on a physical device or a hardware-accelerated emulator before release.

## What to verify next

Use the [Android playback checks](../android/README.md#playback-checks) with a physical phone and Bluetooth headset. Include a network interruption during a seek and a chapter ending at a file boundary. Confirm actual audio, notification actions, sleep timing and progress after reopening. A browser simulation can check the bridge messages and layout but cannot establish those device behaviors.

For a future release, measure whether listeners lose their place after long interruptions before adding optional automatic rewind. Keep intentional seeks exact. Test offline AudioBookmark creation separately from the playback journal so an edit on another device cannot be silently replaced.
