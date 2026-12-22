# Audiobook player UI benchmarks

Companion to the [AudioStream UI audit](../ui-audit-2026-12-21.md), December 21, 2026. These comparisons use official screens, first-party guides, developer listings and release notes. They document interaction patterns. The proposed changes still need usability testing with AudioStream listeners.

## Finding something to play

| Documented interaction | What to try in AudioStream |
| --- | --- |
| [Audible’s app library](https://www.audible.com/help/article/manage-your-library) separates listening status from download status, lets people narrow search to titles they have, and puts **Remove download** in a menu. | Keep discovery in Browse. Promote the [standalone library](../../server/src/routes/browse.ts#L44) to a visible scope with progress filters. Keep access to a server recording distinct from a playable device copy. |
| [Absorb Home](https://raw.githubusercontent.com/pounat/absorb/main/screenshots/home.png) shows progress and time remaining for several unfinished books, plus a separate route back into reading. Its [library](https://raw.githubusercontent.com/pounat/absorb/main/screenshots/library.png) has a compact grid and routes into series, authors and narrators. | Keep the large [Home](../../web/src/App.tsx#L2468) resume card. Put a working Resume control and time left on every In Progress card. Give recent readers a direct way back to their page. Use compact rows for targeted searches so Edition, narrator and duration are legible together. |
| [Absorb’s details screen](https://raw.githubusercontent.com/pounat/absorb/main/screenshots/details.png) gives listening and reading progress space near their respective actions. Its [player](https://raw.githubusercontent.com/pounat/absorb/main/screenshots/absorbing.png) separates the book and chapter timelines around the art and labels History and Read along. | Show the current shared place near Resume in Details. Keep both timelines together in AudioStream’s thumb reach. Test named actions for History and Read along instead of adding more icons to the header. |

## Finding and keeping a place

In AudioStream a jump of at least five seconds offers Undo for eight seconds. In the [two-jump test](ui-audit-2026-12-21/second-jump.png), the second jump replaced the first return point.

| Documented interaction | What to try in AudioStream |
| --- | --- |
| [Libby on mobile and web](https://help.libbyapp.com/en-us/6105.htm) offers [Recent places](https://help.libbyapp.com/en-us/6285.htm) until the title closes. [Smart AudioBook Player on Android](https://play.google.com/store/apps/details?id=ak.alizandro.smartaudiobookplayer&hl=en_US) lets listeners undo accidental file skips through playback history. | In Playback options, list the chapter and time before each jump. Keep entries when minimized and clear them on Stop or a book change. Viewing the list must preserve [`ResumePosition`](../adr/0006-shared-resume-position.md). |
| [Libby’s timeline](https://help.libbyapp.com/en-us/6047.htm) shows chapter breaks, bookmarks and highlights. [Absorb’s Android and iOS client](https://github.com/pounat/absorb#features) uses separate book and chapter bars. | Keep the two [existing timelines](../../web/src/components/PlaybackTimeline.tsx). Try chapter ticks and distinct [`AudioBookmark`](../../GLOSSARY.md#audiobookmark) markers on the book bar only. Merge nearby marks visually and keep each entry selectable in Bookmarks. |
| [Audible’s Car Mode on iOS and Android](https://help.audible.com/s/article/listen-in-the-car?language=en_US) keeps Add a Bookmark alongside play or pause, rewind and voice control. | Try **Bookmark now** in [Now Playing](../../web/src/components/AudioPlayer.tsx). Save the timestamp first, confirm success and offer a title afterward. Keep **Saved** for books. |
| [BookPlayer on iPhone and iPad](https://apps.apple.com/us/app/bookplayer/id1138219998) plays the first unfinished file when the listener taps playlist artwork. | Try **Continue series** on the [series page](../../web/src/components/CatalogCollectionView.tsx). Name the next volume and preserve the listener’s Play Queue order. If the volume needs an import, show that action explicitly. |

## Moving between listening and reading

| Documented interaction | What to try in AudioStream |
| --- | --- |
| [Audible’s app](https://www.audible.com/ep/read-listen) identifies eligible titles with a badge and library filter. Its full-screen player switches to highlighted text for supported audiobook and ebook pairs. | Show **Read along** on [book details](../../web/src/components/BookDetailModal.tsx) and in Now Playing when [timings match both files](../adr/0007-standalone-library.md). Keep **Read** available for an ebook without timings. |
| [Absorb for Audiobookshelf](https://apps.apple.com/us/app/absorb-for-audiobookshelf/id6760673498) can [find a paused passage in an ebook or locate highlighted text in the audio](https://github.com/pounat/absorb/releases/tag/v1.10.0). Its [Android and iOS Beta 10](https://github.com/pounat/absorb/releases/tag/v1.15.1-318) also shows words on the player card. | Offer **Show passage** beside an audio bookmark when the matching text is available. Preview it without starting playback. Try one line of text near the cover before opening the full [reader](../../web/src/components/EbookReader.tsx). |
| [Prologue on iPhone and iPad](https://apps.apple.com/us/app/prologue-audiobook-player/id1459223267) lets listeners tap text to seek on supported devices and languages. Its 2026.5.4 notes describe VoiceOver announcements for chapters, downloads and playback failures. | Give a selected passage a **Play from here** action. Check that VoiceOver and TalkBack announce the destination chapter once without repeating the changing clock. |

## Ending a session

[Absorb](https://github.com/pounat/absorb#features) visualizes the sleep countdown. [Libby](https://help.libbyapp.com/en-us/6049.htm) lets listeners reuse the last duration with one tap. Audiobookshelf’s mobile beta notes describe an optional [Android chime with 30 seconds left](https://github.com/advplyr/audiobookshelf-app/releases/tag/v0.9.81-beta) and [iOS fade before pause](https://github.com/advplyr/audiobookshelf-app/releases/tag/v0.9.80-beta).

First test a visible timer in the [mini-player](../../web/src/components/AudioPlayer.tsx). Start a timer, minimize, then change playback speed. A duration should still expire at the same clock time. A chapter timer should identify the selected chapter and stop at its boundary. Check both with the screen locked before considering optional sounds.
