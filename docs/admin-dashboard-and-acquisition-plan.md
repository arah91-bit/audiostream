# AudioStream admin dashboard and acquisition execution plan

Deliver the dashboard, source selection, quality profiles, upgrades, multipart following, Enhanced EPUB read-along, and local playback alignment together. The first objective is to get a listener from **Import & Play** to a playable, acceptable recording quickly. The admin controls what qualifies and what the server should look for later.

## How to execute this document

The product decisions below are approved. The implementation work orders that follow them are the recommended design, with proposed interfaces and test cases. Keep the observable behavior when a better implementation fits the repository. Implementation may proceed in reviewable slices; there is one user-facing release.

Start from current GitHub main. The source map was checked at commit `649a46d` (Web v0.2.0). Read the root AGENTS.md, GLOSSARY.md, existing ADRs, and docs/self-hosting/release-validation.md in the implementation checkout. The local deployment checkout can contain unrelated edits. Use a clean worktree from the current main tip and bring this plan into it. Record the starting revision and baseline test results. This document does not authorize changing production settings, submitting live downloads, or deploying a release.

**Reading order:** [product decisions](#dashboard-navigation) → [source map](#implementation-source-map) → [durable records](#durable-records-and-ownership) → [work orders](#implementation-work-orders) → [release evidence](#verification-and-release-handoff). Each work order has an observable exit condition. Treat a UI-only switch, a fixture-only native player, or a model endpoint that merely returns HTTP 200 as incomplete for the feature it represents.

## Dashboard navigation

Use a persistent left menu on desktop and a compact section selector on phones. Give each section its own URL, support refresh and browser Back, and protect unsaved edits when navigating. Keep settings and reports behind existing admin authorization.

| Page | What belongs here |
| --- | --- |
| Overview | Listening now, active listeners and listening hours over the last 30 days, most-listened-to books, and actionable service issues. Measure time actually played so seeking ahead does not inflate totals. |
| Queue | Live requests, including waiting for a match, downloading, importing, and waiting for Audiobookshelf to index a copy. Show attempted routes and why a request is waiting. |
| History | Completed imports, upgrades, cancellations, and failed attempts with their selection reasons. |
| Upgrades | Looking for upgrades, Target reached, and Paused. Show current quality, target, last outcome, and next scheduled check. |
| Following | Productions awaiting installments, released and expected parts, and follower counts. |
| Needs review | Unresolved position matches and a Reports filter for listener feedback. A model outage is one service issue. |
| Library & pairing | Audiobookshelf connection, listener address, and pairing QR code. |
| Sources | Discovery catalogs, enrichment, acquisition routes, indexers, connection tests, and source priorities. |
| Profiles | Active profile, named profiles, requirements, format tiers, preferences, language rules, upgrade policies, and selection preview. Support duplication, renaming, and deleting inactive profiles. |
| Book grouping and Notifications | Existing recording grouping tools and notification settings, each reachable directly. |

## Profiles, source order, and language

Only admins assign profiles. Snapshot the profile and its rules on a qualifying new import. Changing the default profile or editing its definition affects future imports. On a book, show its assigned profile name, assignment date, and saved rules. An admin can edit those rules directly or explicitly apply the current profile after seeing what changes. Editing a book does not enroll it in upgrades.

Each enabled acquisition source or indexer has installation-wide priority from **1** (highest) to **50** (lowest), default **25**. Source order stays live for previously imported books. Use it to allocate search effort and break ties between equivalent matches. MAM can be first and AudioBookBay a backup on the requesting admin's installation. Ship neutral source priorities. Keep public TorBox and personal downloader routing boundaries intact. Respect a listener's explicitly selected production or part when one is known.

Separate **Accept for playback** from **Upgrade until**. Let admins require or prefer unabridged narration and decide how to treat missing abridgment metadata. Rank qualities in tiers, allow equal ranks, and let admins allow, prefer, or exclude formats. Cover Enhanced EPUB with synchronized narration, M4B, MP3, M4A, FLAC, Ogg Vorbis, Opus, AAC, and WAV, with a distinct unknown-format policy. Verify actual import and playback capability for each supported path. Offer bitrate thresholds and preferences, instant playback, newer edition, and standard or dramatized narration. A concrete stop marker can rank below the top preference. For example, accept MP3, stop scheduled searches at M4B, and pick Enhanced EPUB if already available. A preference for GraphicAudio or the newest edition alone must not keep a book searching indefinitely.

Set allowed narration languages installation-wide. Profiles inherit the list or narrow it. Rank languages from 1 to 50, default 25. Prefer the higher language tier before format and compare quality within a tied tier. Determine spoken language from explicit recording or selectable track metadata first. If the admin enables title inference, use the likely title language when narration metadata is absent, then the original work's language, then the profile's designated default. Record whether the decision was reported, inferred, or assumed. A known conflicting narration language excludes that copy on an English-only installation. Existing library access continues after a policy change. Make preserving a listener's language on upgrade an editable setting, enabled by default.

Provide an admin **Preview selection** action using the production selection logic. For a given recording, show eligible and excluded releases, quality evidence, source, winner, and tie-break reason. Preview must never submit a download.

## Import, progress, and playback

1. Present one book tile. For an existing playable copy, show the edition the listener will hear. Before a search, keep **Import & Play** generic. **Import & Save** is the choice for later listening.
2. Start preferred sources promptly and stagger backups. Once the first acceptable result arrives, give competitors a short window (initial default **2 seconds**) and pick the best qualifying match received. After **8 seconds** without an acceptable result, show **Still searching** and keep the request in Queue. Interactive requests take precedence over scheduled upgrade work.
3. Show real status changes: search progress, selected recording and source, transfer percentage when available, publication, and library indexing. Include elapsed time or last update during waits. Expose technical detail and request history without requiring it to understand progress.
4. Start playback as soon as the first acceptable copy is verified playable for that listener. Only the initiating device can autoplay, and only while the listener remains on the original screen. Leaving, backgrounding, or starting another book disarms autoplay for that request. Returning does not rearm it. No separate cancel-autoplay button. Completion elsewhere updates Saved and offers a ready notice once per listener across devices.
5. Before an edition is explicitly chosen, the admin profile selects among acceptable recordings behind the tile. A listener-requested specific edition must stay attached to that request. Subsequent cross-production upgrades follow the separate upgrade policy below.

## Upgrade monitoring and transfer races

Upgrade enrollment defaults off. When enabled for a profile, enroll new **Import & Play**, **Import & Save**, and acquisition requests. Ordinary search, bookmarks, and resuming an existing library book do not enroll it. Admins can enroll existing books explicitly.

Enrolled books use their snapshot target. Schedule background searches at an admin-adjustable interval (initial default **24 hours**), stagger them, and respect provider rate limits. Offer **Search now**, individual and bulk **Stop monitoring**, and **Clear upgrade watch list** with a count and confirmation. Clearing removes enrollments across all three filters. It leaves active transfers in the ordinary Queue and keeps multipart follows independent. Turning off future enrollment leaves existing enrollments intact.

Stop scheduled searches at the target. Keep the book under **Target reached**, eligible for a verified better production found during another search if its snapshot allows that change. After an adjustable period without improvement (initial default **90 days**, with a never-pause option), pause scheduled searches and offer manual search or resume. Explicitly unenrolled books receive neither scheduled nor opportunistic upgrades.

With upgrades enabled, allow at most two competing transfers for a genuine improvement. First playable wins immediate playback. If the lower-quality copy wins, the better transfer may finish as the upgrade. Cancel losing public or Usenet jobs only when owned by AudioStream and unused by other requests. Preserve private torrent jobs and seeding files, pre-existing TorBox inventory, and any copy needed by a listener. Keep downloader cleanup separate from library-copy retention.

## Edition handoff and local alignment

Offer per-policy controls for preserving the old edition until listeners finish, keeping both indefinitely, switching at the same timestamp, or matching the spoken passage with local AI. For a new install without configured alignment, default to keeping listeners on their old copies. The requesting admin prefers **local AI matching**, **apply usable matches without review**, **allow cross-production upgrades**, and **wait until the new production covers the listener's place**. These are editable dashboard controls.

Download and verify the better copy in the background. Wait until no listener is streaming the old copy before handoff. Map each listener's latest saved position independently, including deliberate rewinds. Resume at the matched passage on next playback. Retain enough history to undo a bad alignment. Release an old library copy only when retention policy permits and every listener who needs it is accounted for.

Use local speech recognition to obtain timed speech and local alignment to locate the passage using surrounding lines and chapter context. The host has a faster-whisper service with timestamped speech segments. Passage matching across editions still needs implementation. Schedule background work to avoid monopolizing the voice service. Document service connection, model configuration, position policy, and troubleshooting in GitHub. An optional diagnostic may help setup, but no test is required to enable alignment.

An unavailable model defers alignment and preserves the old position. Retry after recovery. If a usable passage is found, apply the admin's confidence/review policy. If no passage can be found after a real attempt, retain the working edition and open one listener-specific review item. Offer retry, manual position, old timestamp, or keep old edition. For an incomplete new production known to end before the current position, wait for later parts when the coverage option is enabled.

## Multipart productions, read-along, and reports

Play available Part 1 without waiting for a complete dramatization. Label the specific production and show each part as ready, released but awaiting a copy, expected on a sourced date, or unannounced. Show totals only when known. Keep progress per production and part. Never autoplay across a missing installment.

Starting a multipart production follows it for that listener, with an unfollow action. Saving a bookmark may offer an explicit follow. Acquire each new part once for the server independently of quality upgrades. Notify each follower once across their devices when it is playable, on their next visit or at a chapter boundary. Offer play and dismiss. If the listener is ahead of the available parts in an alternate production, apply the coverage policy before switching.

Enhanced EPUB requires actual embedded prerecorded narration synchronized to text. Implement ingestion, timing interpretation, playback, highlighting, seeking, and resume on the supported listener clients. A text-only EPUB cannot satisfy an audiobook requirement.

Put a small **Report a problem** link at the bottom of book details and player options. Provide one free-text explanation field. Attach available recording, edition, playback timestamp, and app version. Confirm submission and let playback continue. Reports are admin-visible under **Needs review → Reports**. A wrong-language correction applies to the specific recording.

## Complete-package acceptance

- Verify admin authorization, keyboard and mobile navigation, direct links, browser Back, refresh, and unsaved edits. Confirm existing accounts, Saved entries, profiles, queue items, and playback progress survive upgrade.
- Exercise search deadlines with fast, slow, unavailable, and tied sources. Confirm a priority-1 lower-quality release loses to a better qualifying release received in time. Compare preview with actual selection. Test language ranking, explicit contradictions, inferred language, and ambiguous titles.
- Race two imports, validate listener-specific readiness, navigate away and return, and acknowledge notices from a second device. Confirm exactly one autoplay opportunity and no interruption to an existing stream.
- Verify enrollment and clearing independently, snapshot isolation, live source priority edits, target reached, opportunistic upgrades, inactivity pause, manual retry, provider throttling, and safe recovery after restart.
- Verify two listeners at different positions, a rewind, model outage and recovery, weak and absent matches, cross-production coverage, old-copy retention, and private torrent seeding preservation.
- Exercise an incomplete production, out-of-order installments, one acquisition with multiple followers, and a single notice per listener per part. Verify real synchronized EPUB narration, highlighting, seeking, and cross-device resume before enabling the format for selection.
- Build and test components incrementally. Release them as a single complete package.

## Implementation source map

Paths below are relative to the repository root. Inspect the current callers before changing a shared type.

| Concern | Start here | Existing behavior to preserve or extend |
| --- | --- | --- |
| Owner access and navigation | `web/src/components/OwnerSetup.tsx`, `OwnerConfiguration.tsx` in the same directory, `server/src/routes/owner.ts`, `owner-configuration.ts` | The owner shell gates the configuration forms. Keep owner-code and authorized Audiobookshelf admin access, live configuration diagnostics, QR pairing and saving secrets. |
| Contracts and persistence | `shared/src/index.ts`, `server/src/db/sqlite.ts`, `quality-profile-store.ts`, `saved-store.ts`, `catalog-identity.ts` | Profiles currently live in a JSON document. Saved and queue data predate the proposed fields. Stable identities and existing grab snapshots matter on upgrade. |
| Selection | `server/src/services/quality-ranking.ts`, `discovery-grouping.ts`, `catalog.ts`, `server/src/routes/quality-profiles.ts`, `web/src/components/QualityProfileConfiguration.tsx` | Existing rules are ordered and individually enabled. Edition ranking and ranking download candidates are distinct operations. |
| Acquisition | `server/src/routes/jobs.ts`, `server/src/services/orchestrator.ts`, `personal-grab.ts`, `torbox-account.ts`, `staged-audio-publisher.ts`, `multipart-publisher.ts` | Existing routes pin and recover prior submissions. Public Prowlarr has an explicit approved indexer list. Preserve private/public separation, exact recording verification and listener access checks. |
| Activity and playback | `server/src/services/recording-requests.ts`, `playback-progress.ts`, `server/src/routes/player.ts`, `sync.ts`, `web/src/App.tsx`, `BookDetailModal.tsx` and `AudioPlayer.tsx` under components | The owner's acquisition Queue is a new view. Existing `/api/queue` is the listener's ordered Play Queue. Preserve latest-action progress semantics, including intentional rewinds. |
| Native and offline | `web/src/androidListener.ts`, `web/src/offline/`, Android `PlaybackService.java` and `ProgressJournal.java`, iOS `Player.swift`, `ProgressJournal.swift` and `OfflineState.swift` | Native players own audio sessions. WebView visibility, background playback, and offline journals need real-device or simulator coverage. |

## Durable records and ownership

Proposed storage boundaries below describe the information that must survive restart. Extend existing stores where they already own a fact. Use the existing SQLite migration conventions and update the domain glossary when the meaning of a complete installment differs from that of a complete production.

| Record | Identity and information to persist | Critical invariant |
| --- | --- | --- |
| Installation policy | Stable provider/route and indexer identity scoped to its Prowlarr connection, priority, enabled state; allowed languages, default language, scheduler and alignment policy | Live source settings apply on the next search. Renamed indexers retain their preference; an ID reused on a different connection must not inherit an approval. |
| Book policy | Installation-scoped book identity, snapshot version and contents, original profile ID/name, assignment time and explicit overrides | Multiple listeners can request the same book. A second click, retry or profile rename cannot replace its snapshot. Explicit production selections remain constraints on that request. |
| Acquisition intent and attempts | Shared recording/part identity, requesting listeners, purpose (initial, upgrade, installment), candidate evidence, route scope, downloader job ID, ownership, attempt stage and winning playable item | One submit per chosen attempt; at most two competing transfers. Multiple listeners can independently receive access or notices. |
| Upgrade enrollment | Book, state, target snapshot reference, last check/improvement, next due, pause reason, last outcome and generation | A stale worker cannot reenroll a cleared book. Monitor state and in-flight transfer state have separate lifecycles. |
| Production, installments and follows | Work → production → stable part ID/ordinal, expected count/date and provenance, verified playable items, listener follow/unfollow and ready receipts | Missing evidence means unknown. Deduplicate by production/part/listener across devices and restarts. |
| Edition handoff | Old/new item IDs, listener, source progress revision/time, proposed position, method, confidence, outcome, undo information | A mapping is valid only for the progress revision it analyzed. Keep old copies reachable while required by retention or listeners. |
| Activity, review and reports | Event identity, related attempt/book/listener, timestamp, reason, audience, report text and resolution | History can explain a result after configuration changes. Diagnostic records and UI events must omit credentials and private release payloads. |

**Migration exercise.** Take a consistent SQLite backup of a disposable instance with Saved, Play Queue, receipts, active/failed jobs and a non-default v0.2.0 profile. Before migration, export IDs, ordering, progress, selected routes and effective rules. Add new records transactionally. Decode older profile documents with their original ordered rules and instant-playback switch; unconfigured source priorities become 25 and upgrade enrollment stays empty. Do not enroll the library during migration. Open the migrated DB twice, compare the captured facts, and run SQLite integrity and foreign-key checks. Exercise an old mobile client against the new server for legacy payloads before changing required request fields.

## Implementation work orders

### 1. Establish the admin shell and activity vocabulary

Build a navigable shell around the existing owner forms before replacing their internals. Use stable section URLs under the existing setup entry point and verify that a direct request to each URL serves the app. Group individual provider forms under Sources with separate detail pages or equivalent accessible navigation. Preserve focus, active-link indication, back navigation, and unsaved drafts. On phones, expose the active section in the collapsed menu. Mount or refresh only the visible heavy view.

Build Queue from acquisition requests/jobs and History from recorded outcomes. A waiting request stays visible while a failed attempt can already appear in History. Maintain listener-level authorization when linking to a LibraryItem. For Overview, derive listening time from actual active playback intervals across supported clients, deduplicate reconnects and cap intervals at lost heartbeats. Track concurrent sessions for “listening now”; seeking changes position, never minutes listened. Label the reporting window and show an empty state when historical timing evidence is unavailable.

**Exit:** An owner can go directly from a waiting request to its last attempt and back without losing list state. A normal listener cannot retrieve owner activity by guessing its API URL. Existing setup, requests and grouping tests pass via the new menu.

### 2. Build the policy editor, snapshot store and shared evaluator

Extend the owner profile read/write contract with versioned format tiers, stop tier, enable/require/prefer choices, bitrate, language tiers and default, instant-playback, upgrade enrollment and cross-production options. Keep system-wide installation policies in the owner configuration contract. Validate priorities as integers 1–50, require unique entries per tier list, validate language defaults against allowed choices, and reject contradictory requirements or a stop format excluded from playback. A draft stays editable after a save error. Provide book-level read/edit/apply endpoints guarded by owner access and expose a field-by-field preview before replacing a snapshot. Use a revision on updates to detect stale admin tabs.

Build one pure evaluation function that accepts a snapshot, live source policy, request constraints, candidate evidence and client playback capabilities. Return eligibility, normalized evidence, rejection reasons, quality comparison and target status. Keep discovery providers, acquisition routes, and indexers as distinct fields. In order:

1. Enforce route eligibility, access, recording/part identity and any explicit edition constraint. Check verified audio capability and hard requirements. Normalize language tags; use explicit audio evidence before title inference, original language and profile default. Preserve the inference reason.
2. Apply language tier, then ordered quality preferences to acceptable candidates. Resolve ties by source priority. For genuinely interchangeable copies use a stable identity tie-breaker. Preserve existing ambiguity handling where the recording cannot be verified.
3. Evaluate the concrete upgrade target independently of selection. A higher-ranked available production may win even though the current format already meets the stop target.
4. Feed preview and real lookup from the same evaluation. Preview performs read-only searches and emits a decision trace. It cannot prepare a submission, mutate Saved, or enqueue an attempt.

**Exit:** With a frozen candidate set the preview winner and real winner agree. Repeat with MAM at 1 and AudioBookBay at 25, lower-quality MAM audio, tied and untied English/Spanish tiers, explicitly Spanish narration under an English title, ambiguous “1984,” unknown bitrate, and a text-only EPUB. Editing the global profile changes a new book and leaves the assigned book's decisions intact.

### 3. Separate search, selection, submission and publication

Inventory which existing provider methods submit work or persist a plan. Split lookup from submission where necessary so the scheduler can collect evidence without starting downloads. Adapt the current Spokarr, LibriVox, personal torrent/NZB, and TorBox paths behind the same candidate result shape. An already accessible library copy can start immediately when eligible. Keep working per-route verification in place, including exact public indexer approval, matching recording evidence and complete imported tracks. Never send personal release data to a cloud route. Distinguish a missing release from an unreachable service.

Launch preferred eligible sources first with bounded concurrency; start backups while higher-priority sources are still pending. Use a monotonic clock. Start the two-second collection timer on the **first acceptable result**, not the first response. When the timer expires, commit the best eligible result available at that instant. If no result qualifies by eight seconds, update the user-visible state and continue as a durable request. Late replies cannot create another initial job. Provider deadlines, quotas and backoff persist independently of the UI timeout. A retry uses the existing intent identity.

Record the chosen attempt and ownership before submission. When the remote API cannot accept an idempotency key, assign a recognizable job tag and reconcile queue/history before resubmitting after a crash. If a transfer succeeds, publish and scan as today, verify track completeness and listener access, then declare it playable. Recheck readiness for each listener joining the request. A downloader reporting 100% is not a playback event.

**Exit:** With a controllable clock, a slow priority-1 result cannot hold the first acceptable match indefinitely. Two simultaneous imports for the same recording submit once. Restart immediately before submission, after remote acknowledgement, and during ABS scanning; none of these cases loses the request or creates a second remote transfer.

### 4. Implement progress, autoplay, Saved and notices together

Carry one import intent from the click through the web and native player bridges. Track the initiating device, active screen instance and foreground state. Keep autoplay eligibility ephemeral: navigation away, a background transition, starting another book, or an app restart disarms it. The acquisition stays durable. Import & Save never creates an autoplay intent. Use real provider events and last-update times; never animate a fictitious percentage. Once selected, show sourced production, part and format; change them if a different eligible copy wins the race.

Use the existing ready-receipt mechanism or a compatible extension to claim play/dismiss once per listener across clients. Do not acknowledge successful autoplay until the player actually starts. If the browser blocks playback, offer Play and preserve the ready copy. Distinguish ordinary acquisition notices from followed-installment notices.

**Exit:** Test foreground completion, slow search, leaving then returning, backgrounding Android/iOS, a competing active player, two connected devices, and an offline device reconnecting after dismissal. Exactly the eligible initiating device may autoplay. All clients can later find their authorized copy in Saved.

### 5. Implement monitoring, scheduling and transfer races

Enroll only under the snapshot and triggers described above. Implement due-time claiming with a lease and generation number. Stagger initial due times, yield worker capacity to interactive searches, and honor rate-limit retry windows. Manual Search now bypasses the interval but still honors provider availability. Persist next check and outcome on success, transient error, no improvement, target reached and pause. A genuine improvement resets the inactivity clock. Tests should advance a fake clock rather than waiting a day.

Reevaluate a discovered release against target-reached enrollments by matching work/production identity. Never run a whole-library opportunistic search. Apply the snapshot's cross-production policy and skip explicitly unenrolled records. Implement the three filters and the visible counts for clear/stop operations. Clearing the list invalidates scheduled workers and pending enrollments. It leaves submitted transfers, current library files, profile defaults and follows alone.

For an allowed upgrade race, require a strictly improving second candidate and persist its relation to the first. The first listener-authorized playable item wins the initial handoff atomically. If the better transfer is still pending, let it finish. Cancel a losing job only with positive AudioStream ownership, known eligible public/Usenet provenance, and no other references. For private, unknown-privacy or pre-existing jobs, preserve the remote job/data. Avoid unlinking a seeding file through a shared path. Keep completion events for each attempt and one logical user-facing outcome.

**Exit:** Exercise clear during a leased search, clear during a submitted download, global enrollment off with previously enrolled books, an inactive book resuming monitoring, two finishes in either order, failed import after download, and reprocessing a duplicate completion notification.

### 6. Model installment availability and production-specific follows

Extend discovery grouping to distinguish a published installment from a split file within one installment. The existing multipart import must still reject a damaged or incomplete set of physical tracks. A complete Part 1 can be played while unreleased Part 2 remains an expected installment. Require stable production evidence before grouping dramatizations; preserve admin grouping corrections. Store the source and observation date for release dates and counts. Never manufacture the total from the highest ordinal found.

Represent discovery of a release, acquisition in progress and playback readiness as distinct facts. Start a follow only for the production the listener actually starts (or explicitly follows). Deduplicate acquisition across followers, fan out notices only after verified readiness, and handle an unfollow during download. For gaps, present all known parts and a clear next action, but stop autoplay at the gap. A later release date correction updates the display without creating duplicate notices.

**Exit:** Use two productions of one work, three expected installments, Part 3 arriving before Part 2, two users on three devices, one unfollow, and a changed release date. Check that the correct people receive one ready notice for the correct part and that clearing Upgrades leaves Following intact.

### 7. Build Enhanced EPUB and prove format capability

Start with a small licensed or generated fixture with actual EPUB media overlays and a text-only control. Parse the container rootfile, OPF manifest/spine, XHTML fragment targets, SMIL ordering and audio clip boundaries. Resolve references inside the package, constrain extraction size and entry paths, and render sanitized book content without executable scripts or remote resources. Record supported media types and timing coverage. A filename or MIME hint alone cannot qualify a candidate as Enhanced EPUB.

Prototype one full import with the target Audiobookshelf version first. Prove how the playable audio item, read-along resources and stable book/part identity stay linked. If ABS exposes only the ebook, publish compatible playable audio through the existing staged import and retain a protected read-along manifest keyed to the resulting LibraryItem. Serve text, clips and timing only after the same listener access check used for audio. Avoid creating independent catalog tiles for the text and audio of one edition.

Use one canonical timeline with chapter/fragment offsets for seek, highlighting, bookmarks and resume. Web and native wrappers should map their actual audio clock onto it; do not run a second HTML player behind native playback. Test seeking across an audio-file boundary, background audio, focus restoration, offline playback where a downloaded package is supported, and switching devices. Maintain a tested source/container/codec/client matrix, including formats whose file extensions hide different codecs. Where playback requires a compatible representation, verify that path before marking the edition eligible for that client.

**Exit:** On web, Android and iPhone, start the fixture, see the correct passage highlighted, seek via the text, background/resume and reopen at the correct point. Text-only, missing-track and malformed-timing fixtures cannot win as Enhanced EPUB. A user can still play an eligible ordinary audio copy.

### 8. Implement position mapping, idle handoff and recovery

Protect in-flight playback with session heartbeats/expiry, covering background native playback. A paused or disconnected device must not block retirement forever. When the old copy is idle, reread every affected listener's latest progress and pin the revision. Prefer deterministic mappings for identical audio; for changed productions, extract short timestamped speech windows around the old position, transcribe locally, find candidate passages in the new recording, and rerank against nearby speech and chapter context. Treat repeated dialogue, abridgment, music, missing installments and different spoken languages as explicit cases. Cache reusable transcripts by content fingerprint and alignment algorithm version. Start with one background alignment per host.

Expose enabled policies, local service addresses, confidence/review policy, cross-production/language controls and coverage behavior on the admin dashboard. The known host's faster-whisper service supplies timed segments; discover the configured local model and actual API contracts before writing adapters. Document a setup path for other installations without assuming that hostname, a GPU, or a particular model. Local speech transcription and language-model matching are separate capabilities. Keep audio/transcripts local and omit them from ordinary logs. The admin may enable the policy without running a setup test.

Commit a switch only if the source progress revision is still current and the old item is still idle. If someone resumes or rewinds while alignment runs, defer and recompute using the latest state. Pin old offline downloads to their recording identity; reconcile a late checkpoint before mapping it onto a newer item. Keep per-listener undo information and expose the configured fallback. Weak-but-usable and no-match are separate outcomes. Never delete the only recovery copy before a review or pending handoff is resolved.

**Exit:** Compare a known passage across two differently timed narrations, repeated phrases, a missing scene and a later unreleased part. Run two listeners at different positions, one active native stream, model outage/recovery and a late offline rewind. Verify switch policies and cleanup independently. Provide the promised GitHub setup and recovery guide with a worked example.

### 9. Finish review tooling, reports and operational visibility

Provide paginated owner queries for history, upgrade filters, follows and review items. Separate work-level records from individual listener state in the UI. Show a service outage once, with retry/backoff status. Deduplicate a failed alignment review by listener, edition pair and progress revision. Offer retry, manual position, old timestamp and keep-old actions, with durable resolution and a record of who made the change.

Expose an authenticated listener report action from the small bottom link. Accept bounded free text. Bind listener identity server-side and verify access to the referenced recording before attaching item, edition, playback position and client version. Redact sensitive data in diagnostics. A report does not interrupt playback, submit a new acquisition, or change language policy. Let the admin correct just this recording and explicitly retry when appropriate.

**Exit:** A listener cannot read another user's report or invoke an owner action. An admin can go from Overview to a specific unresolved case, resolve it, and return to the same filtered list. A language correction to a Spanish recording does not relabel the English edition of the same book.

## Suggested API and job boundaries

Use the existing Fastify owner prehandler, shared types and web API client. The following are proposed contract families for the new work. Keep working legacy endpoints compatible and name concrete routes consistently with nearby code.

| Operation | Caller and contract |
| --- | --- |
| Read/edit global profiles and source policy | Owner. Extend existing quality-profile and configuration routes with versioned inputs, validation and read-back. Return masked credential state only. |
| Read/edit/apply book snapshot | Owner. Accept book identity and expected revision. Return the effective snapshot and a diff when applying a global profile. |
| Preview release decision | Owner. Accept recording, draft policy and client capability. Return trace with eligibility, reasons, quality tiers, source priority and winner. No submission. |
| Import, status and ready receipt | Listener. Extend jobs/Saved flows with intent, purpose, selected candidate and actionable stages. Bind reads and receipt claims to listener access. |
| Activity and monitoring commands | Owner. Paginate lists. Enroll, search now, pause/resume, unenroll and clear with separate commands. Return counts, including running transfers that remain after clear. |
| Production follows and notices | Listener for own follow/receipt, owner for aggregate monitoring. Repeated follow, unfollow and dismiss are idempotent. |
| Alignment worker and reviews | Internal worker claims versioned jobs. Owner reads evidence and resolves the listener-specific case. Never expose local service secrets in responses. |
| Reports and overview | Listener creates own report. Owner reads/resolves reports and reads aggregated session/activity stats. |

Worker restart sequence: load active intents and route pins; reconcile outstanding downloader IDs; resume publication or ABS indexing where evidence exists; release expired search/alignment leases; then dispatch interactive work before scheduled checks. Each transition should be retryable without a duplicate transfer, duplicate ready notice, lost rewind, or repeated archive deletion.

## Verification and release handoff

1. **Before editing:** capture baseline tests, existing API samples with secrets removed, populated legacy DB fixture, pre-change screenshots and a route-to-test inventory. In addition to normal success, write regression cases for the differences between queues, submission and playback readiness, and complete files versus complete productions.
2. **Developer checks:** use Node 22, FFmpeg/FFprobe and the repository's supported GNU Coreutils. From repo root run `npm ci`, `npm run build`, `npm run typecheck`, and `npm test`. Use the existing owner, quality-profile, public TorBox, personal NZB/torrent, job-recovery, progress, offline and grouping suites as regression anchors.
3. **Client checks:** from `android/` run `./gradlew --no-daemon :app:testDebugUnitTest :app:assembleDebug` with the JDK/SDK versions in CI. Exercise the real Android player bridge. Run the iPhone build plus the manually dispatched interactive simulator workflow in `.github/workflows/ios.yml`; a successful compile alone does not exercise the listener journey. Capture mobile and desktop dashboard screenshots and web/native playback traces.
4. **System fixture:** run a disposable installation with one library, two listeners, personal and public sources, a slow source, an unavailable source, known audio metadata, two different narrations, split tracks, installments and a media-overlay EPUB. Use controllable clocks for selection, races, scheduling, notices and model outages. Use an actual licensed recording for import/scan/play and alignment evidence. Identify which tests used controlled provider responses and which exercised real services.
5. **Upgrade and recovery rehearsal:** test fresh Compose setup and upgrade from the pre-change DB. Restart while searching, transferring, publishing, aligning and immediately after a clear operation. Verify queue, receipts, source pins, privacy, progress and seeding retention from both the database and the clients. For rollback, rehearse restoring the compatible pre-upgrade DB/config snapshot with its matching image on a disposable copy; account for new activity before reverting a live system.
6. **Complete-package review:** check every product section against its work-order evidence. Include setup/upgrade docs, where to find each control, screenshots of Queue/Profiles/Upgrades, a source-priority example, Enhanced EPUB requirements and the local-AI guide. Verify links and document per-client capabilities. List test revision, commands, fixture provenance and any unresolved behaviors. Keep the integrated release pending until all agreed features have evidence; publish or modify the running installation only under the release task's authorization.

### Worked end-to-end acceptance scenario

Create a profile that allows English, accepts MP3, prefers M4B, stops scheduled upgrades at M4B, and prefers GraphicAudio opportunistically. Give personal MAM priority 1 and public AudioBookBay 40. Enable upgrades for new imports. A listener presses Import & Play on a generic tile. MAM returns an acceptable MP3 first and AudioBookBay returns a verified same-production M4B within the buffer. Expect M4B to win, the chosen narrator/format to appear during import, and playback to start once verified if the initiating screen is still active. Repeat with the M4B arriving late: the MP3 may start first; an eligible upgrade cannot interrupt playback.

Then change the global profile and each source's priority. The assigned book keeps its quality rules and uses the new source priorities on its next search. After reaching M4B, a separate user's search discovers an incomplete preferred dramatization. With cross-production upgrades and coverage waiting enabled, acquire its available installment, keep the advanced listener on the old copy, and follow the missing part. Deliver a single ready notice to each eligible follower when that part becomes playable. Once idle and sufficiently covered, apply local position mapping. Force an outage, recover, then force a no-match: expect a single review case and a recoverable old copy. Clear the upgrade watch list during a separate transfer. The list empties, existing transfers remain in Queue, and the production follow survives.
