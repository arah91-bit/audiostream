# Held-out audiobook discovery replay

On December 9, 2026, the read-only Audiobookshelf replay included 1,626 positive book playback sessions from four listeners. Among 114 complete seven-day windows, 49 contained a qualifying new work, from two listeners. Only seven of those targets were demonstrably present in the reconstructed catalog at recommendation time. The other 42 count as misses for both approaches.

| Observed next-work rank | Title-query shelf proxy | For You personalized shelves |
| --- | ---: | ---: |
| 1 | 0 | 1 |
| 12 | 0 | 2 |
| 45 | 0 | 1 |
| Miss | 49 | 45 |

For You retrieved three targets in its first 15 positions and four in its first 60. The title-query shelf retrieved zero in its 15 positions. Among the seven targets with known catalog coverage, the methods missed three and seven respectively. Two listeners supplied all outcomes, so these counts provide little evidence about other listeners. Impressions and clicks were unavailable. The four matches are later listening outcomes under an offline replay, and actual recommendation exposure and conversion remain unmeasured.

## Recommendation time and outcomes

Each listener's first completed report starts a sequence of nonoverlapping seven-day windows. The replay omits partial windows after the last book report in the installation. At each cutoff it uses that listener's completed reports and the latest candidate metadata available by then. It holds out the first newly started distinct work to accumulate the smaller of 20 active minutes or 25% of runtime within the window, defaulting to 20 minutes for unknown runtime. It skips previous starts, including a session crossing the cutoff. It credits finished sessions only, capping seconds at wall time and conservatively subtracting overlapping report intervals. Future sessions serve only to select and score the outcome. Missing offline activity, unfinished reports and the fixed window boundaries can undercount sustained listening.

Both methods receive the same local candidate snapshots. Session metadata becomes usable when its report ends, including catalog evidence from other listeners. Their seconds never enter the evaluated listener's profile. A surviving LibraryItem and book row contributes its present title, author and genres only after both creation and update timestamps of both rows. Later edits therefore hide some early candidates. Library rows lack historical series associations. Past provider catalogs, search results, deletions, availability changes and grouping corrections cannot be reconstructed. The evaluator neither adds the target to the pool nor drops unavailable targets from the denominator.

For You uses the application's listening profile, CatalogBook grouping and personalized shelf selection at the cutoff. Catalog search returns matching author, series or genre metadata in title order, with a recording-ID tie break and a 60-result limit per query. Ranks follow the displayed shelf order. This evaluates a freshly ranked personalized feed, with zero personalized picks for insufficient history. General discovery, saved feed rotation and historical provider ordering are outside this comparison.

The comparison approximates the former Home “Because you listened to” shelf's **title-query fallback**. It uses the latest completed session as seed, scores by shared distinct case-insensitive title tokens, breaks ties in the same catalog order, retrieves up to 20 recordings, groups Editions, removes previously listened works and shows up to 15. Historical genre-first, author and series rows are outside this baseline. Differences in retrieval depth and the local selection of books affect both methods.

## Controlled checks

Three synthetic windows run separately from the observed sample. With *Engaging the Enemy* as seed, the title shelf returns *Engaging Hearts* and misses the sustained fleet novel *Victory at Dawn*. For You ranks the fleet novel first and excludes the romance collision. With independently established romance listening, For You keeps the fleet novel first and adds *Engaging Hearts* second. The held-out fleet novel qualifies after ten minutes of a 40-minute runtime. A third window checks that overlapping reports cannot turn a short sample into the outcome and a later catalog arrival misses under both strategies.

## Reproduce

Run these commands from `audiobookshelf/` after installing dependencies and building the shared package.

```sh
set -o pipefail
docker exec -i audiobookshelf node - /config/absdatabase.sqlite < scripts/read-replay-history.cjs |
  node_modules/.bin/tsx server/scripts/run-discovery-replay.ts
node_modules/.bin/vitest run server/scripts/discovery-replay.test.ts server/src/routes/browse.test.ts
```

The first process opens SQLite read-only and streams private rows into the evaluator. The terminal receives aggregate counts and rank frequencies only. Rank zero means a miss. Running against a later snapshot can change the counts.
