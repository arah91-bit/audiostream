# Local audiobooks and read-along

## Mount a library

For a new Compose installation, set `AUDIOSTREAM_LIBRARY_PATH` in the Compose project’s `.env` to the host directory containing your audiobooks. The default is `./data/audiobooks`. Compose mounts that folder read-only at `/media/audiobooks`. A server running outside Docker uses `AUDIOSTREAM_MEDIA_DIR` to locate the same directory. The image includes FFmpeg and FFprobe. Both executables must be on the PATH for a source installation.

Existing Audiobookshelf installations need the [account and library migration](../README.md) before they can use local playback. Mount the selected library at the same relative paths used by the source. Keep the listener address stable so clients recognize downloaded books and pending updates.

## Organize books

Use a separate folder for each recording. The scanner checks the library at startup and every five minutes. Review the library report in the owner dashboard and rescan after correcting an issue.

```text
audiobooks/
  W. Grey/
    The Long Road/
      01.mp3
      02.mp3
      cover.jpg
      metadata.json
      The Long Road.epub
      alignment.json
    The Long Road (dramatized)/
      Disc 1/
        01.mp3
      Disc 2/
        01.mp3
  Another Book.m4b
```

- Loose audio files at the library root are separate books. In a book folder, tracks and numbered CD or Disc subfolders use natural filename order. A migrated book uses its original track order and identifiers.
- Keep paths stable. New local item IDs derive from the relative folder or loose filename. Renaming or moving a book can make it appear as a different item. Do not reuse a path for a different recording. Imported editions with a missing track or changed file size require review.
- MP3, M4A, M4B, AAC, OGG, OGA, Opus, WebM, FLAC and WAV files play directly. Decoding depends on the player and device. The server reads durations, embedded chapters and tags with FFprobe. Without embedded chapters, each track forms a chapter. Migrated chapter lists take priority.
- Include `cover.jpg`, `folder.png` or `front.webp` for artwork. When no image file exists the server checks the first track for embedded artwork.
- Name an accompanying EPUB or PDF after the book. A single EPUB in the book folder can also match by location. Check the attached edition before relying on sync. An unmatched supplementary PDF stays separate.
- The scanner skips hidden entries and symbolic links. It reads ordinary files and keeps its index in AudioStream’s database and memory. It does not write to the mounted library.

An optional `metadata.json` in the book folder overrides imported metadata and embedded tags.

```json
{
  "title": "The Long Road",
  "authors": ["W. Grey"],
  "narrators": ["J. Reed"],
  "series": [{"name": "Sea Crossings", "sequence": 2}],
  "genres": ["Adventure"],
  "publisher": "Compass",
  "publishedYear": "2025"
}
```

## Add timed EPUB passages

AudioStream can follow a recording using an existing timing map. The current importer expects an `alignment.json` file beside the recording in its book folder. Timing data must be prepared separately. The server does not transcribe audio.

```json
{
  "revision": "replace with the lowercase SHA-256 digest of the EPUB file",
  "audioSha256": [
    "replace with the lowercase SHA-256 digest of 01.mp3",
    "replace with the lowercase SHA-256 digest of 02.mp3"
  ],
  "cues": [
    {"word": 0, "endWord": 5, "start": 2.3, "end": 4.8},
    {"word": 5, "endWord": 13, "start": 5, "end": 9.4}
  ]
}
```

Run `sha256sum "The Long Road.epub" 01.mp3 02.mp3` from the book folder to get the digests. Use track digests in playback order. Every cue covers a range of words and a range of seconds. The first cue above highlights the first five words from 2.3 seconds up to 4.8 seconds.

- Count words from zero across all paragraphs in spine order, splitting on whitespace. Use the extracted chapters returned by `GET /api/ebooks/chapters?id=BOOK_ID&revision=EPUB_DIGEST`. Omit display-only headings added by the reader.
- Times count seconds from the beginning of the entire recording. Both end values are exclusive. Cues must be sorted, nonempty and nonoverlapping. Gaps are allowed. The importer limits the map to 24 MiB and 300,000 cues.
- The server verifies the audio hashes and timeline, then checks the ebook revision and word bounds against the attached EPUB. A bad map leaves the audio playable. The original chapter or proportional position logic covers unmatched passages.
- For an authorized listener with the matching EPUB, `GET /api/ebooks/progress?id=BOOK_ID&revision=EPUB_DIGEST` returns an optional `alignment` object containing the verified cues, item ID, audio revision, ebook revision, total words and recording duration. Reading updates and playback sessions use these cues to resume at the start of the matching passage.

Open the EPUB and choose **Read along**. The regular player handles playback and the reader highlights the matching passage. **Stop following** pauses playback and leaves the text at that passage.

## Reading on a phone

Use the web listener to request the ebook for your account and wait until it is ready. In the installed app, download the corresponding audiobook or use **Add ebook** on a previous download. Open the downloaded EPUB from **Saved**. The installed apps currently expose the reader through downloaded books. Requesting a new ebook from the book details is available on the web.

The web and Android download paths try to cache verified cues with the EPUB. Offline highlighting requires that cached map. The iPhone download path saves the EPUB and extracted text without a cue map, so it needs a connection to fetch timing data when opening the reader. Reading and approximate position handoff remain available without cues.
