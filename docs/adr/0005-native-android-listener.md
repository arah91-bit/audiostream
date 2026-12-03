# Android uses a native listener

- **Status:** Accepted

AudioStream pairs an installed Android listener with any owner-provided HTTP or HTTPS URL. The Android listener uses the existing Fastify API and does its own native networking and playback. The web listener continues to use the React/Vite stack described in [ADR 0001](0001-bff-and-pwa-stack.md).

The Android app owns the BFF session cookie and encrypts it with an Android Keystore key. A normalized server URL identifies the cookie jar. That URL and the authenticated Audiobookshelf user ID identify the download directory and listening progress journal. A private media data source makes authenticated byte-range requests and declines redirects. These decisions keep app credentials out of pairing links and prevent a paired server or another listener from inheriting a local account's downloads and pending updates.

Native playback also gives background audio and OS media controls a path to a service-owned player. The Android app intentionally starts with the LibraryItem flows needed for pairing, playback, and isolation. The BFF remains the shared contract.
