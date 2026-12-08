# Add an audiobook source and verify playback

This walkthrough adds **LibriVox**, a catalog of public-domain recordings. It needs no source account or API key. You’ll enable it in the owner dashboard, select a specific LibriVox recording as a listener, and check that the imported audio plays.

## 1. Give AudioStream a place to import books

First [connect Audiobookshelf and select its library](README.md#install-and-play-your-first-book). AudioStream needs a writable staging directory and a separate writable destination on the same filesystem. Audiobookshelf must see the destination inside the selected library.

For example, suppose the Docker host stores books in `/srv/media/audiobooks` and Audiobookshelf sees that directory as `/audiobooks`. Create the directories on the host and give the AudioStream container write access.

```sh
mkdir -p /srv/media/.audiostream-work /srv/media/audiobooks/AudioStream
```

Merge these entries into your existing AudioStream Compose service. Keep its existing image, data volume, ports, and other settings. Replace the example paths with the paths on your system.

```yaml
services:
  audiostream:
    environment:
      LIBRIVOX_WORK_DIRECTORY: /imports/work
      LIBRIVOX_TARGET_DIRECTORY: /imports/books
      LIBRIVOX_ABS_TARGET_DIRECTORY: /audiobooks/AudioStream
    volumes:
      - /srv/media/.audiostream-work:/imports/work
      - /srv/media/audiobooks/AudioStream:/imports/books
```

Apply the change and generate a one-time owner code.

```sh
docker compose up -d audiostream
docker compose exec audiostream node server/dist/owner-cli.js code
```

## 2. Enable LibriVox in Sources

Open `/setup` on your AudioStream server, enter the code, and choose **Open dashboard → Sources**. Scroll to **LibriVox** and check **Enable LibriVox search**. The checkbox saves automatically. Reload the page to confirm it stays checked.

![LibriVox settings with Enable LibriVox search checked](images/07-enable-librivox.png)

On the same page, under **Search sources and indexers**, click **Refresh indexers**. Find **LibriVox** and make sure **Search this source** is checked. This control makes the source available to new searches. The playback check below also exercises the import directories and library connection.

![LibriVox listed as a search source with its route enabled](images/08-search-librivox.png)

**Open Library works automatically.** If a selected edition is excluded by your language profile and the primary catalog cannot link it to an allowed edition, AudioStream can look for a bilingual title and matching author credits in Open Library. There’s no Open Library key or switch. LibriVox supplies audio. Open Library helps identify the work.

## 3. Verify a new import as a listener

1. Open the player, sign in with your Audiobookshelf listener account, and choose **Browse**. Search for a public-domain title such as *The Adventures of Sherlock Holmes*.
2. Open a result whose details show **Recording from LibriVox**. If several editions are listed, match the recording title and narrator to the LibriVox project you want. Choose an **On Demand** recording that you don’t already own. An existing library copy opens directly with **Play** and skips the import.
3. Click **Import & Play** and keep the details open while AudioStream imports the recording. The example below shows where the button appears.

   ![Example On Demand book details with Import & Play visible](images/05-on-demand.png)

4. When **Now Playing** opens, tap **Play** if your browser paused autoplay. Confirm the title, listen for narration, and watch the elapsed time advance. Seek ahead and check that playback resumes. Reopen the book from your library and confirm that it plays there too.

   ![Example Now Playing screen with chapter and playback progress](images/06-on-demand-playing.png)

The settings screenshots show LibriVox enabled on a clean installation. The two listener screenshots illustrate the controls using a sample title and a simulated import.

## If the check stops early

| What you see | What to check |
|---|---|
| Search results from other catalogs only | Recheck both LibriVox controls in **Sources**. Try a public-domain title and expand its editions. |
| The selected recording is excluded | Check the narration language against the active profile under **Profiles**. |
| Search works, but import fails | Check the three directory settings, write permissions, and the destination path as seen by Audiobookshelf. Open **Needs review** in the owner dashboard for the recorded failure. |
| The book appears in the library, but you hear nothing | Open **Now Playing**, press **Play**, and check the browser’s audio output and the listener’s access to the library. |
