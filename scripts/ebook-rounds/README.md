# Audiobook and EPUB verification

This is an optional owner verification tool for a Docker installation using the standard /app/data volume. It uses the configured Audiobookshelf owner, live download clients, and AudioStream database. Normal reader use does not require it.

Run from the AudioStream project directory with Bash, Python 3, Docker Compose and flock. The default target is the current Compose project's running audiostream service. Set `AUDIOSTREAM_CONTAINER` to a running container name for a different project. The worker uses that container's image. Developers can set `DEPLOY` to a compatible source checkout with an already compiled server to test changes before deployment.

- `bash scripts/ebook-rounds/run.sh --audit` checks completed rounds without submitting downloads or updating playback. It writes the report to `data/ebook-rounds/audit.json` in the AudioStream data volume.
- `bash scripts/ebook-rounds/run.sh --draw` shows the next five titles without importing them.
- `ROUNDS=4 bash scripts/ebook-rounds/run.sh` runs up to four batches and stops at a recorded streak of 20. Each completed batch contains five titles.
- `bash scripts/ebook-rounds/run.sh --recover --storage-only` retries prior download or file errors. Use `--matching-updates` in place of `--storage-only` for affected title formats and exhausted release attempts. Omitting both filters retries all unresolved nonlecture records. Recovery can submit new downloads.

The first draw shuffles recordings that have no known ebook and keeps one copy per normalized title and author. Subsequent rounds keep the order and exclude the recognized lecture collections. Audio dramas stay eligible. The runner reuses tagged jobs, checks the recording revision and EPUB hash, and stores paired ebooks and passage maps under the owner account. No listener checkpoints are created. Download jobs, including rejected editions, remain subject to the normal download client retention policy.

Read the audit's verifiedBest and bestRange after a run. Interrupted batches, recoveries and approximate adaptations do not count toward that figure. A partial map means that the measured narration covers a portion of the EPUB. It can still have five independent speech matches. An empty invalid list means that the saved pairs passed the revision and map checks. Unpaired items are reported separately.

Keep the data volume private. It holds original draws, titles, source events, revisions and the account-specific order. The runner requires Docker access and reads credentials from the existing container configuration.

## Recovery and sync checks

Use `--recover --single` to retry unpaired recordings without separately titled books. Use `--recover --collections` for recordings with named book boundaries, including partially recovered sets. Those two filters are mutually exclusive. A partial set keeps its existing imports and reading positions. The runner checks its audio revision and boundaries, then searches only for missing volumes. In the reader, opening a partial set after a day triggers a background retry. Both paths can submit downloads to the configured clients. The runner skips membership downloads by default.

Run `--audit` after recovery. Each set counts once per recording. The `sets` entries give the draw number, number of volumes verified, and total number of volumes. The audit checks each EPUB's digest, its link to the recording, saved audio range, map, and round trips between words and seconds. For segmented recordings, `coverage` is the percentage of audio within matched intervals, rounded to the nearest percent. It does not measure word-by-word accuracy. The saved point count can include calculated boundary points on individual volumes.

The original streak stays separate from recovery. An approximate adaptation, a recovery, an incomplete set or a segmented recording cannot increase the verified streak. For the measured sync results use `summary.verified`, `summary.invalid` and `summary.verifiedBest`. The historical `completed` field counts the first attempts.
