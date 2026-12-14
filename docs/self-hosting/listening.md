# Listen, request books, and download for offline use

Open the owner's listener link and sign in with your Audiobookshelf account.

- **Home** shows books in progress and discovery rows. Open a book to see its details.
- **Browse** searches the catalog. Choose an edition and click **Play** for a book in your library. An on-demand edition can start a request through the owner's Spokarr connection. Follow its status in **Saved**.
- **Now Playing** has chapter navigation, book progress, playback speed, and a sleep timer. Minimize the player to continue browsing.
- **Saved** holds saved books, downloads, and acquisition status. Use the queue to set up your next books.
![AudioStream Now Playing screen with book and chapter progress, transport controls, and playback speed](images/03-now-playing.png)

## Take a book offline

1. Open the web player over HTTPS on the device you'll take with you. Localhost also works for testing on the same machine.
2. Sign in while connected, open a book you own, and choose **Download**. Keep the tab open until the player reports the book is available offline.
3. Open **Saved** and start the downloaded book. Before traveling, disconnect and verify you can reopen the player and seek chapters using that same browser profile.
4. Go online again on the same profile and account to sync pending changes. Browser downloads are local to the device and can be lost if its site data is cleared.

For Android and iPhone builds, see [Download the mobile apps](../../README.md#download-the-mobile-apps).

## Switch between reading and listening

On a [reader-enabled server](ereader.md), open the book and choose **Import & Read**. Use **Read ebook** from the player and **Listen** from the reader to switch between a paired EPUB and its recording. [See the listener wiki for reader controls and partial collections](https://github.com/arah91-bit/audiostream/wiki/Read-and-listen).
