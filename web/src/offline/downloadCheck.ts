import type { EbookImport, PlaybackSession } from '@audiostream/shared';
import { fetchForListener, nativeListener } from '../androidListener';
import { readEbook } from './ebookDownload';
import { getLastKnownUser, type StoredOfflineDownloadRecord } from './offlineStore';
import { offlineStorage } from './storageContract';

type NativeCopy = { session: PlaybackSession; totalBytes: number };
export type AudioCheck = 'ready' | 'missing' | 'unsupported' | 'unverified';
export interface DownloadCheck {
  audio: AudioCheck;
  readable?: EbookImport;
  missingText: boolean;
}

export async function nativeCopies(signal: AbortSignal) {
  if (!nativeListener) return;
  const response = await fetchForListener('/android/download/list', { method: 'POST', signal });
  if (!response.ok) throw new Error('Local storage unavailable');
  const copies: NativeCopy[] = await response.json();
  return new Map(copies.map(copy => [copy.session.libraryItemId, copy]));
}

// Inspect metadata, never buffer a book's audio in memory to render a shelf.
export async function checkAudio(
  user: string, record: StoredOfflineDownloadRecord,
  native: Map<string, NativeCopy> | undefined, signal: AbortSignal
): Promise<AudioCheck> {
  const { libraryItemId, session, trackUrls } = record;
  const tracks = session.tracks;
  // Legacy records could omit track URLs. The worker may still be able
  // to serve these files, so allow Play without promising readiness.
  if (!record.mediaCacheVersion && !trackUrls?.length && !native) return 'unverified';
  if (!tracks?.length || !trackUrls || tracks.length !== trackUrls.length ||
      tracks.some((track, i) => !track.streamUrl || track.streamUrl !== trackUrls[i])) return 'missing';

  let bytes = 0;
  if (native) {
    const copy = native.get(libraryItemId);
    if (!copy || copy.totalBytes <= 0 || copy.session.duration !== session.duration ||
        copy.session.tracks.length !== tracks.length ||
        tracks.some((track, i) => track.ino !== copy.session.tracks[i].ino)) return 'missing';
    bytes = copy.totalBytes;
  } else {
    const name = record.mediaCacheVersion === 2 ? offlineStorage.AUDIO_CACHE_PREFIX + user : 'audiostream-audio-v1';
    const cache = await caches.open(name);
    for (const track of tracks) {
      if (signal.aborted) return 'unverified';
      const file = await cache.match(track.streamUrl);
      if (!file || file.status !== 200) return 'missing';
      const size = Number(file.headers.get('Content-Length'));
      const signature = file.headers.get('X-AudioStream-Track');
      if (signature && signature !== encodeURIComponent(JSON.stringify(track))) return 'missing';
      if (!file.headers.has('Content-Length')) return 'unverified';
      if (!Number.isSafeInteger(size) || size <= 0) return 'missing';
      bytes += size;
    }
  }
  const expected = record.audioBytes ?? (companions(record).length ? undefined : record.totalBytes);
  if (expected != null && bytes !== expected) return 'missing';
  const player = document.createElement('audio');
  if (tracks.some(t => !t.mimeType || !player.canPlayType(t.mimeType))) {
    // An app decoder can support additional formats beyond its embedded browser.
    return native || !player.canPlayType('audio/mpeg') ? 'unverified' : 'unsupported';
  }
  return 'ready';
}

function companions(record: StoredOfflineDownloadRecord) {
  return record.ebooks?.map(copy => copy.item) ?? [];
}

export async function checkDownload(
  record: StoredOfflineDownloadRecord,
  native: Map<string, NativeCopy> | undefined | null,
  signal: AbortSignal
): Promise<DownloadCheck> {
  const user = getLastKnownUser()?.id;
  if (!user || signal.aborted) return { audio: 'unverified', missingText: false };
  const audio = native === null ? 'unverified' : await checkAudio(user, record, native, signal).catch(() => 'unverified' as const);
  let readable: EbookImport | undefined;
  let missingText = false;
  for (const item of companions(record)) {
    if (signal.aborted) break;
    try {
      await readEbook(user, record.libraryItemId, item);
      readable ??= item;
    } catch {
      missingText = true;
    }
  }
  return { audio, readable, missingText };
}
