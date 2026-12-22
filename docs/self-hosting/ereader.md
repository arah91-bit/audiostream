# Set up the ebook reader

A listener can open an EPUB or PDF from the book details or **Settings → Saved → Ebooks**. A paired EPUB can share a reading position with its audiobook. The web, Android and iPhone readers use the same signed-in server. Ebook files stay on the server, so opening one requires a connection.

## Run a reader-enabled server

The published **v0.3.1** image predates the reader. For a new installation, use Git and Docker Compose on the host. Run the following from a directory where you want to keep the project.

```sh
git clone https://github.com/arah91-bit/audiostream.git
cd audiostream/audiobookshelf
docker compose -f compose.yaml -f compose.local.yaml up -d --build
curl --fail --retry 10 --retry-connrefused --retry-delay 2 http://localhost:5058/api/health
```

Once the service starts, the health check returns `{"ok":true}`. Follow [the dashboard setup guide](https://github.com/arah91-bit/audiostream/wiki/Docker-Quick-Start#before-opening-the-dashboard) to connect Audiobookshelf. For an existing installation, [back up the data volume](operations.md#back-up-and-restore) first. Keep the same Compose project, port, storage mounts and data volume when you add the local build. Running a new project in another directory can create an empty installation.

## Verify your first book

1. Open the owner dashboard at `/setup#passage`. Under **Passage sync**, leave the ebook reader enabled. The default **Coarse sync** works without a model server.
2. Choose a book you can already play. In Audiobookshelf, use the primary ebook or a supplementary EPUB or PDF whose filename matches the book title. For example, pair *The Lantern Map* with `The Lantern Map.epub`. Make sure the listener can access that item.
3. Sign in as a listener, open that book and choose **Import & Read**. This searches for the ebook without reimporting the existing recording. There is no library-wide scan. Keep the details open to start reading when the file is ready.
4. Open **Settings → Saved → Ebooks** and choose **Read**. In a paired EPUB, choose **Listen**. Check that playback starts near the text and use **Read ebook** to return.

For a new on-demand book, **Import & Read** also requests the recording when available. The two requests can finish separately. **Import & Play** can start a companion search when the reader is enabled. [Reader controls and troubleshooting](https://github.com/arah91-bit/audiostream/wiki/Read-and-listen)

## Choose ebook sources

AudioStream checks the selected Audiobookshelf item first. With Fine sync it can reuse a matching EPUB or a named story in the listener’s existing imports. It then tries configured ebook indexers, followed by catalogs. A metadata match can still require edition review. Use sources you are authorized to access. Configured services can receive the title and author.

### Catalogs

The local Compose overlay passes optional variables from the server environment or a private `.env` file beside `compose.yaml`. [See the example](../../.env.example). Project Gutenberg is enabled by default. For a server that should use only its attached books, disable Gutenberg and leave the other catalogs and ebook indexers unconfigured.

```dotenv
EBOOK_GUTENBERG=false
```

To add an OPDS service, supply its search address separately.

```dotenv
EBOOK_CATALOGS='[{"name":"My library","searchUrl":"http://ebooks:8080/opds/search?q={query}"}]'
```

Use an address reachable from the AudioStream container. Replace the example with an OPDS 1 search URL containing `{query}`. The service should return Atom entries with title, author, language and direct acquisition links using `application/epub+zip` or `application/pdf`. For files hosted elsewhere, add a `downloadOrigins` array of trusted origins to that catalog. Include the scheme, hostname and optional port, without a path.

| Optional variable | Purpose |
| --- | --- |
| `EBOOK_ANNA_OPDS`, `EBOOK_MOBILISM_OPDS` | Owner-provided OPDS search endpoints. These services require a compatible feed. |
| `EBOOK_ANNA_INDEX` | Path inside the container to an optional SQLite metadata index. It can help identify authors, volumes and collections. The index contains no ebook files. |
| `EBOOK_ANNA_URL`, `EBOOK_ANNA_KEY` | HTTPS origin and private member key for direct Anna’s Archive integration. Member downloads may use account quota. An OPDS override takes precedence over direct search. |
| `EBOOK_ANNA_DOWNLOAD_ORIGINS`, `EBOOK_MOBILISM_DOWNLOAD_ORIGINS` | Comma-separated extra download origins for the selected source. Leave blank when none are needed. |
| `EBOOK_ANNA_MEMBER_DELIVERY` | Set to `true` only to allow public HTTPS delivery hosts returned by the member API. The default is off. |

To avoid using member quota, leave `EBOOK_ANNA_KEY` unset. The member delivery flag controls which hosts may serve a file, and switching it off can still allow a member request. Keep keys out of source control. After changing the environment, run `docker compose -f compose.yaml -f compose.local.yaml up -d` again from the project directory.

### Indexers and download clients

AudioStream uses ebook category 7020 with configured Prowlarr indexers. Set up [SABnzbd for Usenet](operations.md#enable-personal-nzb-acquisition) or [qBittorrent for torrents](operations.md#acquire-personal-torrents-with-qbittorrent). Each client needs its complete set of five directory settings and the corresponding mounts. Verify that the completed folder is readable inside AudioStream. The search reuses tagged jobs and skips identical file contents before trying other candidates. Rejected jobs follow the download client’s retention policy.

If the completed directory is a separate filesystem, you can set `AUDIOSTREAM_DOWNLOAD_MOUNT` to its exact container path. AudioStream can then detect an empty mount point during recovery. Leave it unset if the directory shares a filesystem with its parent.

## Improve passage matching

**Coarse sync** uses chapter names and relative progress. **Fine sync** uses short audio clips to locate corresponding text. Connect a speech service, select **Fine sync**, and save the preference. Ollama can help distinguish similar text candidates. [Connect local speech recognition and Ollama](https://github.com/arah91-bit/audiostream/wiki/Connect-local-speech-and-Ollama)

Fine sync can verify a story inside a collection, identify matching intervals in an adaptation, and link distinct EPUBs to named boundaries in one recording. When a passage falls outside a verified interval, the reader keeps its place and avoids a jump to unrelated audio. A partial set stays readable. Opening it again after a day can retry missing volumes. Replacing a recording can invalidate its old passage map. PDFs keep a local page position and do not support passage sync.

## Recover a failed import

| Listener message | What to check |
| --- | --- |
| **No matching ebook found** | Check the title, author, volume and language. Confirm the configured source offers a compatible file. |
| **Ebook edition needs review** | A candidate could not be confidently tied to the requested edition. Check the translation and volume before attaching a copy. |
| **Ebook search failed** | Check the source connection, downloader and completed folder. Choose **Retry ebook** from book details when the problem is resolved. |

Only the owner can supply a manual URL. Open `/setup#ebooks`, select the request and confirm the listener and edition. Paste a direct, public HTTPS URL for a supported EPUB or PDF of up to 64 MiB, then select **Import ebook**. Use a hostname with a public IPv4 address and the standard HTTPS port. Redirects, login pages and private network addresses are unsupported. A failed attempt leaves the request open. Configure Pushbullet under **Installation & notifications** for alerts about new failures.

Back up the AudioStream data volume to retain imported ebooks, volume links and paired passage positions. Appearance, bookmarks and PDF page numbers are local to the browser or app.
