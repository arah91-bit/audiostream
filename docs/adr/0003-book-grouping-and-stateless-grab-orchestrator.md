# ADR-0003: Group recordings and verify complete acquisitions

AudioStream groups catalog results by work and keeps distinct performances as separate Editions. The active installation QualityProfile chooses among eligible Editions and compatible releases where a route can compare them. The default prefers instant playback, then applies GraphicAudio, newest edition release date, highest bitrate, and M4B in that order. Explicit Edition selection fixes the target recording, including its ordered parts.

AudioStream shares acquisition work across listeners and persists Saved subscriptions, recording requests, and route provenance in SQLite. Spokarr's own queue remains the source of its download status. Personal Prowlarr releases stay on their configured local download clients, and a selected local release stays on its route. An independent public or account lookup uses server-verified catalog evidence. Playback and owner Retry are the entry points for release discovery.

A job becomes ready for a listener after Audiobookshelf exposes one complete item and the listener's credentials can read its current manifest. Multipart Spokarr acquisition requests every exact part in listening order. The staged route assembles the parts outside the watched library and records the request IDs, source items, track order, and chapter sequence. Its single atomic publication gives the whole production one library item and one resume position. Other staged publishers also verify their own provenance and the scanned item after moving the finished draft.

## Consequences

- Progress is available through job status and SSE to listeners who have their own durable Saved subscription. Reopening a job rechecks the listener's access and the current recording evidence.
- The initiating foreground player can autoplay while it is still waiting for the same job. Saved can offer a ready notice when the listener returns.
- A failed Play persists a private Saved entry and deduplicates the owner request before an optional Pushbullet alert.
- The [multipart Spokarr installation guide](../self-hosting/operations.md#enable-multipart-spokarr-imports) describes the separate staging library and directories.
