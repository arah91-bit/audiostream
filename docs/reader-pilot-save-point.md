# AudioStream reader pilot save point

December 11, 2026

The one-book pilot is ready for review. The next development session starts with the **book sourcing pipeline**. Keep the pilot available as a reference for how acquisition hands off to the reader and the audiobook player.

## Where to pick up

| Item | Location |
|---|---|
| Main development workspace | AudioStream checkout on branch `codex/self-hosted-listeners`, base `7afc9db` with local changes |
| Reproducible pilot source | Local commit `abb84e5` on `codex/prototype-reader-flow`, worktree `/tmp/audiostream-reader-flow` |
| Pilot and dashboard | [The Art of Seduction](http://127.0.0.1:8876/?pilot) and [Passage sync settings](http://127.0.0.1:8876/setup?pilot) |
| Build, restart and regeneration | `pilot/README.md` in the pilot worktree |
| Project decisions | [Wayfinder map](https://github.com/arah91-bit/audiostream/issues/116), [improvement plan](reader-delivery-and-improvement-plan.md), and [shared resume ADR](adr/0006-shared-resume-position.md) |

The checkpoint contains the pilot UI, local server and preparation scripts, 45 chapter labels, and 224 matched locator pairs. The book files, extracted EPUB text, generated browser bundles, machine-specific media paths, and live policy are local. The pilot listens on loopback and neither changes deployed AudioStream nor writes progress to Audiobookshelf. The shared resume ADR and production fixes remain in the main working tree. The [prototype decision ticket](https://github.com/arah91-bit/audiostream/issues/123) is still open.

## Product decisions

- **One book entry, audiobook-first.** Keep **Import & Play** primary. **Import & Read** replaces **Import & Save** in the existing button row. **Queue** and **Save** stay. Either import action starts both searches for a newly imported book. The action the listener chose opens when its own format is ready. The other search finishes in the background.
- **Keep the current import behavior.** If the listener leaves the selected book while an import is underway, the result becomes available later without opening a screen or starting audio over another task. Preserve the existing path through Saved.
- **Keep navigation consistent.** Expanded Now Playing retains the existing bottom navigation, including one-tap Home. The ordinary reader has Home, Listen and Fullscreen. Fullscreen shows just the book. Tap the text or press Escape to restore controls.
- **Make conventional reading useful on its own.** The prototype has horizontal paging, vertical scrolling, table of contents, font family, size, weight, line spacing, alignment, margins, and Day, Night, Night Contrast, Sepia, Sepia Contrast, Twilight and Console palettes. Speed Read is tucked into the reader menu. It uses character-width chunks and a fixed focal point. Controls hide in motion and reappear on pause.
- **Launch formats.** EPUB gets the complete reading experience. Text PDFs get page resume and qualify for Speed Read and passage sync when the extracted text has usable reading order. Scanned PDFs get page resume. OCR can wait. Other supported formats are optional. The first release targets web/PWA.
- **One place per listener and book.** Listen, Read and Speed Read share a ResumePosition. The newest real activity timestamp wins, including deliberate rewinds. Viewport restoration and mode projections leave the activity timestamp alone. Production sync should work both ways with Audiobookshelf. Approximate or missing passages fall back automatically using the closest supported position, then the last known place or beginning if necessary.
- **The admin chooses the sync path.** Coarse sync uses chapter names and progress, with no AI-service call. Fine sync uses locally indexed transcripts and can recheck the audio on handoff. Ollama can rerank competing passages. If the model disagrees when the options are reordered, or inference is unreachable or slow, use the saved index. An installation with no configured policy defaults to coarse. This pilot is set to fine. Readers have no mode selector.

## Work completed and verified

Production catalog matching preserves Unicode titles, gives exact ASINs precedence, and avoids assigning another edition’s recording to an ambiguous candidate. Catalog merge deduplicates all matched edition IDs. The Android player reconciles pending offline progress before requesting fresh online playback. Server and web regression cases, the production build, and Android unit tests passed for those changes. Live Android behavior with multiple devices remains unverified.

The pilot uses the supplied 2010 Penguin EPUB of *The Art of Seduction* and the existing unabridged M4B narrated by Joseph Powers. It reads 50 spine sections and preserves extracted paragraph boundaries. Illustrations and publisher styling are omitted. All 45 original audio seek markers now show a number and title derived from locally transcribed clips matched to the EPUB. Where a named section spans multiple audio markers, its title repeats with a different number.

The fine index grew from nine to 224 locally corroborated points. On five sampled positions outside the index, median estimated error against local transcript matching fell from 302 words to 3 words. This is a targeted check, with exact accuracy throughout the book still unverified. Browser tests verified Read → Speed Read → Listen → Read with real files, pause on return to reading, resume after refresh, titles in both players, and both admin-selected sync paths. The coarse path worked with the alignment endpoint blocked and made zero alignment requests. The fine path made two on the tested round trip. Progress is stored in the browser for this pilot.

## Next session · Book sourcing pipeline

Start from the [approved sourcing and pairing decision](https://github.com/arah91-bit/audiostream/issues/120#issuecomment-7565418839) and [provider research](https://github.com/arah91-bit/audiostream/issues/117#issuecomment-7565246063). The one-book pilot loads its pair directly and has no production acquisition jobs.

1. Start at the existing book details and audiobook GrabJob entry points. Define how a newly imported book records separate audio and ebook status. Reuse existing audiobook acquisition and Saved recovery.
2. Follow the agreed provider order. Check an ebook already attached to the audiobook in Audiobookshelf. Then use owner-configured catalogs with direct downloads, followed by Project Gutenberg. Allow owner-provided files and treat metadata-only results as leads. Anna’s Archive remains a possible later integration.
3. Pair by work, language, translation when relevant, and volume or text scope. Use an ebook identifier to support the match, without assuming it equals the recording’s ASIN. Prefer EPUB among equally good matches. Ambiguous acquisition candidates go to manual choice. Automatic passage fallback is a separate behavior after a companion has been paired.
4. Verify each acquired file is complete, readable, and supported before marking it ready. Record provider provenance, edition evidence and asset revision so matching remains stable and changes can invalidate alignment when necessary.
5. Exercise both import actions with each asset finishing first, then repeat with a missing companion, a wrong translation, an ambiguous pair, a retry and a listener who leaves. Verify the audiobook stays independently playable, no background result steals focus, and already-owned titles do not get backfilled.

Keep deployment and the production renderer, durable server resume, and two-way Audiobookshelf integration as separate implementation milestones. The local pilot demonstrates the handoff while the sourcing pipeline is built.
