# AudioStream · Code and UI review

18 December 2026 · Web player, native listeners, owner dashboard and server

**Release decision** — Keep the running service and distribution files at the earlier playback release until the local fixes have been built and tested together. The highest-impact fixes protect resume positions, local playback and unsynced changes. The first UI work I recommend is restoring access to controls at narrow widths, correcting contrast and making failed searches distinguishable from empty results.

## Scope and evidence

The three checkouts differ substantially. The review used actual source trees with existing local modifications. The identifiers below refer to the base commits. Each checkout also has local edits. Changes in this review are local. No production data, publication, deployment or navigation redesign was involved.

| Key | Source and starting point | What was examined |
| --- | --- | --- |
| W | Docker source `audiostream-deployed` at `2f6ca3f` plus local changes | Running web assets, listener and owner flows, Audiobookshelf integration, server, offline storage and service worker |
| A | App build branch `codex/downloaded-playback-1218` at `c234f16` | Packaged web assets, Android and iOS bridges, audio, storage, background sync and matching server source |
| D | Development `codex/self-hosted-listeners` at `7afc9db` plus work in progress | Standalone and migration paths, web and mobile listeners, reader, access rules and jobs |

**Method** — I traced playback, chapter changes, backgrounding, reconnects, queue writes, preferences, Saved, search, acquisition, reading, ownership and account boundaries. I used failing regressions, synthetic accounts, local audio and PDFs, SQLite fixtures, automated accessibility scans and manual screen inspection. The UI evidence comes from the existing bundled builds, before the review fixes. All covers in the captures intentionally use the same test icon.

**Coverage** — 352 captures across 46 named states, including 142 axe scans. These counts include repeated views. Web viewports ranged from 320 × 568 to 1440 × 900 with tablet and 844 × 390 landscape checks. I exercised light and dark themes, reduced-motion settings, simulated 200% root text, keyboard traversal, failed search, local files, offline and expired sessions. The Android and iOS runs used the packaged web UI in Chromium with simulated native interfaces, plus native source and unit tests. The 200% check tests layouts under stress. Native text scaling still needs verification.

**Limits** — No physical-device, screen-reader, full Xcode, external catalog, real listener or production migration test in this review. The owner tests covered navigation and representative forms, mostly empty collections, without sending real invitations or changing accounts. These checks cannot establish full WCAG conformance or rule out every defect. Some behavior must be verified in a signed build with real media.

## Corrected defects

Each row describes one related failure or group of failures. “All” means all applicable source variants. Source names are relative to the checkout in the scope column. Server paths begin at `server/src/` and web paths at `web/src/` unless stated otherwise.

| ID | Scope | Failure and fix | Main evidence or source |
| --- | --- | --- | --- |
| B01 | W A | Hiding the tab after a switch from transcoded audio to a download saved 945 seconds while the listener was at 965. Checkpoints now read the active audio element. | `components/AudioPlayer.tsx` and `offline.test.tsx` |
| B02 | All | Early skips were lost when track metadata arrived. Two 30-second skips from 1300 now yield 1360 seconds. | `components/AudioPlayer.test.tsx` |
| B03 | All | A pending end event could defeat chapter sleep, starting another file or the next book. Suppress that event when sleep has already stopped playback. | `components/AudioPlayer.tsx`, chapter and final track cases |
| B04 | W A | An offline launch could hang waiting for the identity endpoint. A known offline device now starts with the locally stored identity and respects explicit sign-out. | `App.tsx` and `offline.test.tsx` |
| B05 | All | A gateway response could bypass a cached shell. Return the cached shell on server failures and permit the matching local playback fallback. Preserve authorization responses. | `web/sw.js`, `offline/mediaCache.test.ts` and playback start in `App.tsx` |
| B06 | All | A stale snapshot could replace a pending change, including changes made during a sync request. Merge pending preferences, queue and bookmark edits before sending and after acknowledgement. | `offline/syncManager.ts` and its tests |
| B07 | All | Out-of-order queue responses could undo edits. Serialize writes, defer offline changes, roll back rejected operations and suppress false success notices. | `App.tsx`, delayed rejection and reorder tests |
| B08 | All | A failed play or acquisition could remove a queued book. Advance only after playback opens or acquisition is accepted. | `App.tsx` queue handlers |
| B09 | A D | Android could block on a stalled prefetched range even after the matching download completed. Recheck the local file during the wait. | `TrackSource.java` and `TrackSourceTest.java` |
| B10 | A D | One unavailable title stopped later progress uploads on both mobile platforms. Keep the failed checkpoint pending, continue other books and stop for authentication failures. | `ProgressJournal.swift`, `ProgressJournal.java` or `ListenerLibrary.java` |
| B11 | A D | iOS accepted a truncated one-byte download. Verify the stored manifest, files and byte totals and allow repair on a new save. | `Downloads.swift` and `OfflineSupportTests.swift` |
| B12 | D | The iOS bridge rejected the reader's EPUB and PDF requests. Permit the validated chapter and file routes. | `ListenerWebView.swift` and `Pairing.swift` |
| B13 | D | A stale pending iOS checkpoint could beat a deliberate Read Along seek, including a rewind to zero. Respect explicit starts and preserve the original mirrored timestamp. | `Player.swift` and `ProgressJournal.swift` |
| B14 | W A | Delayed text-to-audio synchronization could overwrite newer activity. Recheck the stored location, revision, mode, item and timestamp immediately before writing. | `routes/passages.ts` and `services/playback-progress.ts` |
| B15 | All | Missing playback positions defaulted to zero. Reject invalid progress and session values while preserving intentional zero positions. | `routes/player.ts` and `routes/progress.ts` |
| B16 | All | Invalid snapshots could overwrite preferences or leave partially updated collections. Validate the submitted collections before changing stores. | `routes/sync.ts`, `routes/preferences.ts` and `lib/validation.ts` |
| B17 | All | A device clock ahead of the server could undo a subsequent queue clear or preference change on replay. Advance timestamps beyond the stored edit. | `db/queue-store.ts` and `db/preferences-store.ts` |
| B18 | D | A reconnect could resurrect an acquisition that had already been played. Save its dismissal when playback starts. | `db/saved-store.ts` |
| B19 | All | Decoding a book ID twice could remove a different title containing literal percent escapes. Use the route's decoded parameter once. | `routes/queue.ts` and `routes/saved.ts` |
| B20 | All | Failed audio requests held upstream response bodies open. Cancel rejected bodies and preserve the range response header where supplied. | `routes/player.ts`, including HTTP 416 checks |
| B21 | W A | A changed catalog key could leave the same acquisition with two different Saved IDs. Preserve the outer ID and reconcile legacy job snapshots without duplicating the book or blocking preference sync. | `App.tsx`, `routes/sync.ts` and `routes/sync.test.ts` |
| B22 | D | Browse sent a copy of each partial query to a debug endpoint and left prior results selectable while typing. Remove that endpoint and its logging, keep the debounced search and retire stale results. | `App.test.tsx`, `routes/library.ts` and `routes/catalog.test.ts` |
| B23 | D | A transient search failure cached an incomplete catalog for a minute. Cache successful sources independently and retry the unavailable source. | `routes/library.ts` |
| B24 | All | A temporary library failure made an owned book appear unowned after reconnection. Do not cache an incomplete category response. | `routes/browse.test.ts`, same category before and after recovery |
| B25 | All | A recording changed while its companion PDF was loading. The previous file won the race. Verify the current attachment after parsing and fetch the replacement. | `services/ebook-attachment.test.ts`, two distinct PDF hashes |
| B26 | All | Default request logs included searches and author names. Fastify now records route patterns. Checked real application log output with synthetic requests to search and author endpoints. | `app.ts`, incoming request serializer only |
| B27 | All | When Wi-Fi remained connected, a stalled identity or Play request could hang indefinitely. Wait up to 2.5 seconds for each of those requests when cached data provides a fallback. Test a stalled request, explicit sign-out and an HTTP 403 in the browser. | `App.tsx`, `api.ts` and `offline.test.tsx` |

The request logging change affects future Fastify access entries. It does not edit historical logs, proxy logs or unrelated upstream error messages.

## UI review · Approval requested

**Keep** the prominent Resume button, explicit forward and back intervals, large central playback control, chapter sleep options, alternatives to queue dragging, reader typography choices and library status. The shipped book dialog handled focus, Shift+Tab and Escape well. In sampled keyboard walks I found no completely covered Home focus targets.

P1 addresses blocked actions, incorrect messages or accessibility barriers. P2 improves listening and recovery. P3 covers refinements. Each suggestion includes an acceptance check. The report separates measured issues from proposed improvements. None of the following design changes has been made.

### A · Accessibility and layout

Use at least 4.5 to 1 for normal text and 3 to 1 for qualifying large text, following [WCAG contrast](https://www.w3.org/TR/WCAG22/#contrast-minimum). The [WCAG target minimum](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) is 24 × 24 CSS pixels with spacing, inline and other exceptions. Use [Apple's 44-point recommendation](https://developer.apple.com/videos/play/wwdc2024/10085/?time=845) and [Android's 48 dp target](https://developer.android.com/guide/topics/ui/accessibility/apps) as ergonomic goals. Measurements below are CSS pixels in Chromium. Device measurements and accessibility exceptions require separate checks.

| ID | Priority | Finding | Proposed change and check |
| --- | --- | --- | --- |
| U01 | P1 | Admin Home reached 352 px at a 320 px width. Search sat outside the viewport. Apps omit Dashboard. | Collapse Dashboard into an accessible compact action first. Fit the brand and both actions without page scrolling at 320 px. Check [reflow](https://www.w3.org/TR/WCAG22/#reflow) with long labels. |
| U02 | P1 | At 200% simulated text on a 390 px screen, live Home reached 701 px. The player clipped toolbar actions. | Wrap headings and move secondary actions into a labeled menu. Check 200% text and 400% desktop zoom, including landscape. See [resize text](https://www.w3.org/TR/WCAG22/#resize-text). |
| U03 | P1 | Muted `#71717a` on `#090b10` and `#12151f` scores 4.07 and 3.76 to 1. Light `#64748b` on `#f6f7fb` scores 4.44. | Adjust shared muted colors in `index.css`. Verify metadata, labels, placeholders and durations on every background. Target at least 4.5 for normal text. |
| U04 | P1 | Light Settings shows white on `#d97706` at 3.18 to 1 for four selected controls. Presets depend heavily on color. | Use dark text on a lighter fill or darken the selected fill. Include a check and a programmatic selected state. Verify [use of color](https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html) in grayscale. |
| U05 | P1 | Home produced 29 target-size flags in the 390 px fixture. Stacked author and series links measured 16–17 px high. | Increase hit areas and separation or put secondary navigation in details. Recheck actual nearest-target distances and exceptions. |
| U06 | P1 | Development's `BookDetailModal.tsx` left focus on the launcher. Shift+Tab reached background search and Escape left the modal open. | Restore the shipped dialog behavior. Focus Close, cycle in both directions, keep the background inert, support Escape and restore the opener. Follow the [modal dialog pattern](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/). |
| U07 | P1 | Bookmark Save is named “Add bookmark”. The reader button displays a chapter but is named “Contents”. | Include visible words in the accessible name, such as “Save bookmark” or “Chapter 1, contents”. Test speech commands. Manually evaluate queue counts and mini-player flags. See [label in name](https://www.w3.org/WAI/WCAG22/Understanding/label-in-name.html). |
| U08 | P1 | Login uses adjacent labels without explicit field associations. Errors have no live role and the screen lacks a main landmark. | Connect labels to inputs, keep autocomplete, provide one main region and announce failed submission once. Check that tapping Username focuses the field. |
| U09 | P2 | On the Home fixture 14 covers repeated adjacent title text. Cards have multiple tab stops. | Use empty alt text on decorative images inside named controls. Retain names on image-only buttons. Verify one title announcement per action. |
| U10 | P2 | Card scaling and transitions have no general reduced-motion override in the main styles. | Respect motion preferences. Keep auto-scroll opt-in with an immediate stop action. Test the player and reader with motion disabled. |


### B · Playback, offline listening and navigation

| ID | Priority | Finding | Proposed change and check |
| --- | --- | --- | --- |
| U11 | P1 | At 844 × 390 the live player shows cover and title first. Its 269 px scroll area contained 591 px of content. Pause and skip required scrolling. | Put a smaller cover beside the metadata and keep transport visible. Test 844 × 390, 320 × 568 and devices with safe-area insets. |
| U12 | P1 | Live playback and the mini-player looked the same after a simulated disconnect. The offline state was easier to find in Settings. | Show a quiet source label for streaming, playing a download or waiting for the server. Separate pending sync. Announce transitions once without interrupting audio. |
| U13 | P1 | Downloads sit below other Saved lists. A title shortened to “The Ni…” beside Add ebook, Play and Delete at 390 px. | Put title and author above actions and offer a direct Downloaded filter. Test two similar long titles at 320 px. |
| U14 | P2 | The player title became “Now Pl…” at 390 px and “No…” at 360 px. The top row includes six icons. | Preserve 48 px targets. Omit the redundant heading at small widths or move less frequent actions to a labeled menu. Distinguish stop from minimize. |
| U15 | P2 | Chapter and book sliders are both 28 px high with similar styling. Only one has a leading label. | Label both scopes, enlarge seek areas, separate them vertically and provide elapsed and remaining time in speech-friendly form. Test keyboard and touch seeking. |
| U16 | P2 | Back from Chapters minimized the whole player in live Chromium and the Android back-handler simulation. Escape closed the sheet. | Dismiss the topmost sheet first, then minimize on the next Back. Test all player panels while audio continues. |
| U17 | P2 | Saved is under Settings in W and A. The app mini-player changes four primary slots to three. D exposes Saved in the primary bar. | Choose stable destinations. One candidate is Home, Browse, Saved and Settings with a persistent mini-player during playback. Compare time to find downloads before adoption. |
| U18 | P2 | Queue move and remove controls measured 28 × 28 px. The drag handle was 24 × 32 and bookmark delete 32 × 32. | Preserve move buttons while increasing spacing and touch areas. Announce the moved title and new position. Test keyboard reordering with long titles. |
| U19 | P2 | Clear Queue, Reset Progress and Remove Download can take effect immediately. Reset sits beside Mark Finished. | Offer Undo where possible. Confirm expensive or irreversible actions with title, count or file size. Test cancellation while playing. |
| U20 | P2 | Locked transport controls dim. The small lock icon is the main recovery cue and Close remains nearby. | Make lock status and Unlock clear. Decide whether closing is protected. Test waking a phone and resuming without losing a session. |
| U21 | P2 | Saved distinguishes “Downloaded” from “Offline ready”, but a stored file may still require a server codec. | Indicate actual playability on this device and companion text availability. Explain unsupported or broken files and offer recovery. Test MP3, unsupported audio and a partial file. |
| U22 | P3 | Last sync displays the preferences timestamp. Last edit and last successful sync can differ. | Display the last successful reconciliation with day and pending changes. Clarify what Sync Now will do while offline. |

### C · Discovery, reading and administration

| ID | Priority | Finding | Proposed change and check |
| --- | --- | --- | --- |
| U23 | P1 | With both search requests returning 503, the shipped UI showed “Results (0)”, “No audiobooks found” and Request a recording. | Distinguish failure, partial library results and genuine zero matches. Preserve the query and offer Retry. Pass source availability through the API. Check 503, timeout, empty success and recovery. |
| U24 | P1 | Chromium showed two clear symbols side by side in the search field. The custom button measured 16 × 16 px. | Keep one clear action with an adequate target and accessible name. Keep focus in the field. Test browsers with and without a native cancel button. |
| U25 | P2 | Counts and empty states changed without a live region in the failed search fixture. | Announce the settled count or failure once. Avoid reading every keystroke. Check [status messages](https://www.w3.org/TR/WCAG22/#status-messages) with rapid input. |
| U26 | P2 | Genre chips and shelves hide horizontal scrollbars. Desktop users may miss additional items. | Provide scroll controls or View all when content overflows. Retain touch scrolling. Test keyboard, mouse and short shelves. |
| U27 | P2 | Details places Download alone on a second row and repeats author, narrator, duration and edition. | Keep Play primary, group frequent actions in a balanced layout and consolidate metadata. Preserve edition choice, ownership and reporting. Test multi-part titles. |
| U28 | P2 | The reader has a top bar, chapter bar, five tools and app navigation competing with page space. | Prioritize text with an obvious way to restore controls. Preserve position across full screen, rotation, resizing and returning to audio. Test first and last chapters. |
| U29 | P2 | Appearance has seven 38 × 42 px swatches and a long list of options. | Allow wrapping, name each palette, identify selection beyond color and keep common options first. Verify all palettes, layouts and Reset at large text. |
| U30 | P2 | Android setup uses input hints. The iOS form relies on native text fields. This observation comes from code inspection. | Keep a persistent server label and a manual path after camera denial. Associate errors with fields. Test autofill, keyboard dismissal, VoiceOver and TalkBack on devices. |
| U31 | P2 | Owner Sources reached 2747 px in the phone fixture. Connection and save actions vary across forms. | Group by provider, show configured, unsaved and failed states, and summarize validation by Save. Check that switching sections preserves drafts. |
| U32 | P2 | Add user defaulted to explicit content allowed. Library scope and permission explanations appear separately. | Put a summary of library and permission next to Create user. Preserve existing policy. Verify both restricted and unrestricted selections. |
| U33 | P3 | Owner overview shows counters. Issues require separate visits to Queue, Ebook imports and Needs review. | Link actionable counts to filtered lists and include freshness, empty and unavailable states. Test direct links and browser Back. |
| U34 | P3 | Preference chips are 34 px tall. Reader, player and owner controls use different selection, focus and close treatments. | Consolidate control sizes, rings, errors and selected states. Keep reading themes and large transport buttons. Check [focus visibility](https://www.w3.org/TR/WCAG22/#focus-not-obscured-minimum) near fixed navigation. |


## Verification and next steps

| Checkout | Server tests | Web tests | TypeScript | Android unit tests |
| --- | --- | --- | --- | --- |
| W · Docker source | 519 passed | 167 passed | Passed | Native apps use A |
| A · App build source | 503 passed | 154 passed | Passed | 25 passed |
| D · Development | 341 passed | 149 passed | Passed | 16 passed |

The suites overlap across versions. Counts are per checkout. The final web and server runs used each project's full Vitest suites and shared, server and web type checks. Android ran with Gradle 8.13 on isolated sources, skipping the web-copy task. Swift offline fixtures passed for both app sources, with listening-time fixtures in A. Swift ran under Linux with test-only path hashing substituted for CryptoKit. Android packaging, signing, SwiftUI, AVPlayer and WKWebView still require fresh build and device verification.

The host restarted during this review. Temporary captures were cleared, so the visual report recreates eight representative examples with the packaged app assets and synthetic fixtures. The review counts above refer to the initial run. After storage remounted, the service resumed on its existing image and returned HTTP 200. The new source changes are separate from those running assets and the previous app downloads.

### Remaining engineering risks

1. **Recording identity** — In W and A, the server does not consistently send a revision or original byte lengths. An HLS playlist represents an entire book. A different recording with the same item ID and duration can look identical. Carry a stable manifest revision through download and playback. Test replacing a recording with the same duration and supporting older downloads.
2. **Offline format support** — A browser that depends on server transcoding cannot decode every downloaded original. Verify compatibility before declaring it playable. Consider a compatible offline rendition when the source codec is unsupported. Confirm offline seeking after a cold restart.
3. **Upgrade compatibility** — W and A store `passage_positions` while D expects `reading_positions`. Rehearse a conversion against copies of both schemas and verify listener IDs, timestamps and revisions before switching to standalone. The [upgrade guide](standalone-upgrade.md) identifies the branch mismatch.
4. **Operational verification** — Build the Docker variant and the packaged listener from their respective sources. Run a real signed iPhone build and an Android install. With a locally downloaded book, interrupt only the server, then use airplane mode, seek, lock, cross a track boundary and reconnect. Confirm a deliberate rewind survives and another device's newer progress wins.
5. **Maintainability** — `App.tsx` and `AudioPlayer.tsx` each own multiple asynchronous workflows. Separate queue persistence, identity restoration and media lifecycles behind tested functions. Run the same replay fixtures for all variants to catch the next divergence.
6. **Test automation** — Preserve browser tests for 320 px, landscape and enlarged text, keyboard-only dialogs and 503 responses. Add device testing with VoiceOver, TalkBack, Bluetooth controls and interrupted transfers. Include a realistic large library and a second listener. Avoid enforcing raw axe counts as a release gate without checking exceptions.

## Standards

Focused comparison of `git diff origin/main...c234f16` against `7bd85e4`, one commit titled “Keep downloaded audiobooks playing through server disconnects”. No hard breach of a documented standard surfaced. Two judgments follow in the order reported by the independent standards review.

1. **Possible Speculative Generality** — In `ListenerLibrary.java:60–67` and `Downloads.swift:37–40`, `stored.optLong("sizeBytes", bytes)` and `saved["audioRevision"] as? String == session["audioRevision"] as? String` refer to fields absent from the shared playback contract and payloads in that commit. Two missing revisions compare equal. For iOS HLS this leaves item ID and duration as evidence for local handoff. Specify the recording identity and test same-duration replacements.
2. **Possible Duplicated Code** — `AudioPlayer.tsx:169–175` and `offline/downloadManager.ts:27–38` both combine `getLastKnownUser()?.id` with `readOfflineSnapshot(...).downloads.find(...)`. Share the active listener's download lookup. Keep browser codec checks in the player.

## Spec

The original request was for downloaded audiobooks to continue when the server disconnects, across the web player and apps. The focused change added handoff handling to all three. The independent review found no unrelated scope changes.

1. **Partial** — For “even if that book is downloaded locally”, `AudioPlayer.tsx:168–177,658–673` adopts the download only if the browser can decode all original tracks. The happy-path test returned “probably” for every codec. Unsupported tracks still require transcoding.
2. **Incorrect checkpoint** — For “disconnect from the server” during playback, the HLS-to-file transition changed the audio element at `AudioPlayer.tsx:1111–1113`. The pagehide and visibility handlers at lines 876–891 retained the old element. The regression saved 945 seconds at an actual position of 965. B01 corrects this locally.

**Standards** had two judgments, with recording identity the main concern. **Spec** had two findings, with the stale resume checkpoint the most serious confirmed defect.
