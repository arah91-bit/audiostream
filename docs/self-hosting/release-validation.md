# Verify the unified audiobook release

Use this checklist to validate an upgrade on a disposable copy of an existing installation. The evidence below records the first-release checks for [#76](https://github.com/arah91-bit/audiostream/issues/76) and the release verification in [#99](https://github.com/arah91-bit/audiostream/issues/99).

## Upgrade and library playback

1. [Back up AudioStream](operations.md#back-up-and-restore) and use a separate volume for the candidate build. Use SQLite's backup API if taking a snapshot while the source database is running. Open the source database read-only and apply migrations to the copy.
2. Open the upgrade copy twice. Compare Saved records, Play Queue entries, and embedded acquisition snapshots with the pre-upgrade copy. Check that `PRAGMA quick_check` returns `ok` and `PRAGMA foreign_key_check` returns no rows. The existing-installation snapshot retained 7 Saved records, 6 queue entries, and 3 embedded acquisition snapshots across both starts. Both integrity checks passed. The v0.2.0 candidate repeated this check on the pre-upgrade backup and repeated the Doctorow playback check below.
3. With only Audiobookshelf connected, sign in as a listener and search by title alone for Cory Doctorow’s *The Reverse Centaur’s Guide to Life After AI*. Open the matching library copy and play it. A disposable Audiobookshelf instance with the existing no-ASIN recording mounted read-only returned it in AudioStream search and served audio with HTTP 206. [Library-only acceptance](https://github.com/arah91-bit/audiostream/issues/77)

## Large genre and library fixture

Spokarr caps genre search at 250 books. Its public catalog source, Audible, accepts zero-based pages of 50 products. A live US Fantasy check returned distinct first ASINs on pages 4 and 5, and repeated the final window for higher page numbers. AudioStream uses the Spokarr region and the last matching ASIN to continue that ranking. If it cannot establish the boundary, it keeps the Spokarr results. [Spokarr search handler](https://github.com/BlugDeg/Spokarr/blob/ba1895a18640ef9719c8eb8c10ff69b73af7cb15/server.mjs) · [Audible Fantasy page 5](https://api.audible.com/1.0/catalog/products?category_id=18580607011&products_sort_by=BestSellers&num_results=50&page=5)

The browse-route fixture reached result 251 in order across three listener pages, dropped a repeated ASIN at the upstream boundary, and opened the owned LibraryItem at Audiobookshelf position 501. One local run took 82.28 ms cold with nine mocked upstream calls and 2.77 ms cached with zero calls. These timings measure route processing against fixtures.

## Source capabilities and live checks

| Source | Capability | Live evidence |
| --- | --- | --- |
| Audiobookshelf | Library discovery and playback | Library-only Doctorow check above. |
| Spokarr | Audiobook discovery and acquisition | The multipart check used controlled Spokarr responses and a real Audiobookshelf scan. One item contained three ordered MP3/M4B tracks, with chapter offsets at 0, 2, and 4 seconds. [Complete import](https://github.com/arah91-bit/audiostream/issues/78) |
| AudiobookDB | Verified audiobook discovery | Title-only search in a disposable AudioStream instance found George MacDonald Fraser’s *The General Danced at Dawn*, read by David Monteath. Saved retained the author and recording (`audiobookdb::WrW6z3TYm9VF`). The same title returned zero books in the live Audiobookshelf library and zero products from Spokarr’s configured catalog search. [AudiobookDB acceptance](https://github.com/arah91-bit/audiostream/issues/79) |
| Audnexus | Verified audiobook discovery | Title-only search and Saved worked for *Project Hail Mary* narrated by Ray Porter with other catalogs disabled. [Audnexus setup and hosted service status](operations.md#enable-audnexus-search) |
| LibriVox | Verified audiobook discovery and direct acquisition | Title-only search distinguished solo and ensemble projects for *Pride and Prejudice* and saved the selected project. A separate acquisition used real Archive.org audio, published two ordered tracks into one playable Audiobookshelf item, and reused the same item after restart with Spokarr disabled. [LibriVox discovery](https://github.com/arah91-bit/audiostream/issues/81) · [LibriVox import](https://github.com/arah91-bit/audiostream/issues/87) |
| Hardcover | Verified audiobook discovery for eligible audio editions | With other catalogs disabled, title-only search returned Ray Porter's *Project Hail Mary* and excluded a print-only control. [Hardcover acceptance](https://github.com/arah91-bit/audiostream/issues/82) |
| Google Books | Enrichment of verified works | The anonymous endpoint returned HTTP 429. A keyed live check remains unverified. Controlled tests verify attribution and exclude print-only results from discovery and suggestions. [Google Books enrichment](https://github.com/arah91-bit/audiostream/issues/83) |
| Personal Prowlarr with local qBittorrent or SABnzbd | Acquisition through the corresponding local client | Controlled client transfers and Audiobookshelf readiness checks. [Personal torrents](https://github.com/arah91-bit/audiostream/issues/89) · [Personal NZBs](https://github.com/arah91-bit/audiostream/issues/90) |
| TorBox account and separate public Prowlarr | Account inventory and public release lookup for acquisition | A read-only lookup against approved public indexers returned five audiobook results. The live lookup stopped at Prowlarr results. Exact recording selection, AudioStream routing, and TorBox transfer remain covered by controlled tests. [TorBox account](https://github.com/arah91-bit/audiostream/issues/91) · [Public TorBox lookup](https://github.com/arah91-bit/audiostream/issues/92) |

To repeat a live discovery check, select a known recording, enable its provider, and make sure the test library has no matching item. Disable the other catalogs, search by title alone, inspect the author, narrator and format, then save and reopen the selected Edition. For independent coverage, also check the same title against the library and Spokarr and record both misses. For public acquisition, follow the [separate public lookup setup](operations.md#enable-public-prowlarr-acquisition-through-torbox), disable personal Prowlarr, and use a known public recording with a verified narrator. Record the live lookup and the controlled transfer evidence separately.

## Cross-device listener checks

Use the same listener on both clients and a disposable acquisition fixture. Choose an alternate Edition and verify it stays selected through progress and complete import. Leave the initiating player during startup and check that completion leaves the book in Saved with one ready notice across clients. Start a fresh acquisition in the foreground and verify autoplay. Confirm that completing another acquisition leaves existing playback uninterrupted. Rewind on one client, then reopen playback on the other and check it resumes at the newer, lower position.

- **Android and Chromium.** An Android 16 emulator and Chromium exercised alternate Edition selection, acquisition progress, foreground native autoplay, cancellation during preparation, uninterrupted existing playback, and the shared ready notice. The Chromium client's playback API returned the newer position after an Android rewind. [Android acceptance](https://github.com/arah91-bit/audiostream/issues/97)
- **iPhone.** The native Swift checks, unsigned simulator and device builds, and simulator launch passed in the [iPhone build](https://github.com/arah91-bit/audiostream/actions/runs/47903076799). The [first interactive simulator run](https://github.com/arah91-bit/audiostream/actions/runs/47911402140) reached the login form and stopped at an ambiguous Sign in selector. The test now targets the form’s button. The [retry](https://github.com/arah91-bit/audiostream/actions/runs/47916771265) timed out after launching the simulator app and before starting XCTest. The [extended simulator run](https://github.com/arah91-bit/audiostream/actions/runs/48080702967) tracks the interactive journey.

## Book details accessibility

On the Android 16 `sr_test` emulator, TalkBack 16.0 was active in the packaged app built from `0fe9c73`. A double tap opened the *Fixture 1* details sheet. UI Automator exposed the named dialog, author, Editions, queue action and Play action. Background navigation was absent from the accessibility tree. Focus stayed inside the sheet for 18 Tab presses and 18 Shift+Tab presses. Escape closed the sheet and returned focus to the *Fixture 1* card.

The emulator reported that text-to-speech was not ready. The spoken TalkBack announcement and the VoiceOver journey on an iPhone still need verification. [Book details accessibility acceptance](https://github.com/arah91-bit/audiostream/issues/72)

## Repeatable regression tests

Run these commands from the repository root with Node.js 22, FFmpeg, FFprobe, and GNU Coreutils 9.4 or newer installed.

```sh
npm ci
npm run build
npm run typecheck
npm test
```

Build and typecheck passed on Node.js 22.23.5, along with 164 server tests and 109 web tests.

- **Discovery and owner corrections.** Server fixtures verify library-only search, isolated providers, print-only filtering, recording grouping, and owner Combine and Separate corrections across restart while preserving Saved and progress. [Owner grouping tests](../../server/src/routes/grouping-corrections.test.ts)
- **Acquisition.** Server fixtures verify Spokarr lookup without an ASIN, edition and quality choices, ordered import, local torrent and NZB routing, and cached and uncached public TorBox copies. They exercise fallback to a compatible copy after failures, route recovery on restart, and zero personal release traffic to TorBox. [Public TorBox tests](../../server/src/routes/public-torbox.test.ts) · [Personal torrent tests](../../server/src/routes/personal-torrent.test.ts) · [Personal NZB tests](../../server/src/routes/personal-nzb.test.ts)
- **Requests and playback.** Fixtures cover request deduplication, alert retry, listener authorization, dismiss and library fulfillment, native player bridges, progress reconciliation, and ready notice acknowledgement. [Request recovery tests](../../server/src/routes/job-recovery.test.ts) · [Web listener tests](../../web/src/App.test.tsx)
- **Native builds.** [Pull request checks](../../.github/workflows/pull-request.yml) run Android unit tests and assemble a debug APK alongside the web and server checks. Manually dispatch the [iPhone workflow](../../.github/workflows/ios.yml) to run its simulator journey against the controlled HTTP fixture and collect the test result bundle.

The v0.2.0 image passed the [fresh Compose installation check](../../scripts/smoke-compose.sh), including setup assets, listener authentication guards, the version endpoint, and SQLite initialization.
