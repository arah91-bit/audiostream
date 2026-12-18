import { isAtPlaybackEnd } from '@audiostream/shared';
import { saveEbook, removeEbook } from './ebookDownload';
import { rememberPassage, offlineProjection } from './readingSync';
import { nativeListener, fetchForListener, iosListener } from '../androidListener';
import type {
  CatalogBook,
  DownloadedEbook,
  OfflineDownloadRecord,
  PlaybackSession,
} from '@audiostream/shared';
import { api } from '../api';
import {
  getLastKnownUser,
  readOfflineMutations,
  readOfflineSnapshot,
  writeOfflineDownloads,
  type StoredOfflineDownloadRecord,
} from './offlineStore';
import { resumeTrack } from './resumableTrack';
import { offlineStorage } from './storageContract';

function audioCacheName(userId: string): string {
  return `${offlineStorage.AUDIO_CACHE_PREFIX}${userId}`;
}

// Fallback for tabs where Cache Storage is available but no worker controls
// the page. Keep the same listener and completed-record checks as sw.js.
export async function readDownloadedTrack(userId: string, itemId: string, path: string) {
  const download = () => getLastKnownUser()?.id === userId
    ? readOfflineSnapshot(userId).downloads.find(d => d.libraryItemId === itemId && d.trackUrls.includes(path))
    : undefined;
  const record = download();
  if (!record) return;
  const name = record.mediaCacheVersion === 2 ? audioCacheName(userId) : 'audiostream-audio-v1';
  const cached = await (await caches.open(name)).match(path);
  if (!cached?.ok) return;
  const blob = await cached.blob();
  if (blob.size > 0 && download()?.downloadedAt === record.downloadedAt) return blob;
}

function requireActiveListener(userId: string): void {
  if (getLastKnownUser()?.id !== userId) {
    throw new Error('The active listener changed during the download');
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

const pendingMediaWrites = new Map<string, Promise<unknown>>();

async function serializeMediaWrite<T>(
  userId: string,
  libraryItemId: string,
  write: () => Promise<T>
): Promise<T> {
  const key = JSON.stringify([audioCacheName(userId), libraryItemId]);
  // Web Locks coordinate tabs. Keep a local queue for browsers without them.
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return await navigator.locks.request(key, write);
  }
  const previous = pendingMediaWrites.get(key);
  const next = (previous ? previous.catch(() => {}) : Promise.resolve()).then(write);
  pendingMediaWrites.set(key, next);
  return next.finally(() => {
    if (pendingMediaWrites.get(key) === next) pendingMediaWrites.delete(key);
  });
}

export function downloadLibraryItem(
  userId: string,
  book: CatalogBook,
  libraryItemId: string,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
): Promise<OfflineDownloadRecord> {
  return serializeMediaWrite(userId, libraryItemId, async () => {
    signal?.throwIfAborted();
    const audio = await storeLibraryItem(userId, book, libraryItemId, pct => onProgress?.(Math.min(99, pct)), signal);
    const ebooks: DownloadedEbook[] = [...audio.ebooks ?? []];
    let totalBytes = audio.totalBytes;
    try {
      requireActiveListener(userId);
      const { items, enabled } = await api.ebooks(AbortSignal.timeout(8000));
      if (enabled === false) return audio;
      const ready = items.filter(e => e.status === 'ready' && e.asset && e.book.libraryItemId === libraryItemId);
      if (!ready.length) {
        const { item } = await api.attachedEbook(libraryItemId, AbortSignal.timeout(8000));
        if (item?.status === 'ready' && item.asset) ready.push(item);
      }
      const tracks = audio.session.tracks.map(t => [t.ino, t.startOffset, t.duration]);
      for (const item of ready) {
        if (ebooks.some(e => e.item.book.id === item.book.id)) continue;
        try {
          requireActiveListener(userId);
          const map = await api.offlinePassages(item.book.id, item.asset!.revision).catch(() => null);
          const matched = map?.itemId === libraryItemId && map.duration === audio.session.duration &&
            JSON.stringify(map.tracks) === JSON.stringify(tracks);
          if (matched && map.position) await rememberPassage(userId, item, map.position);
          totalBytes += await saveEbook(userId, libraryItemId, item);
          ebooks.push({ item, anchors: matched ? map.anchors : [] });
        } catch { /* A missing volume should not discard other downloaded books. */ }
      }
      if (ebooks.length === (audio.ebooks?.length ?? 0)) return audio;
      const record = { ...audio, ebooks, totalBytes };
      await writeOfflineDownloads(userId, downloads => {
        requireActiveListener(userId);
        return downloads.map(entry => entry.libraryItemId === libraryItemId ? record : entry);
      });
      return record;
    } catch {
      requireActiveListener(userId);
      return audio;
    } finally {
      onProgress?.(100);
    }
  });
}

async function storeLibraryItem(
  userId: string,
  book: CatalogBook,
  libraryItemId: string,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
): Promise<OfflineDownloadRecord> {
  const reportProgress = (percent: number) => {
    setPausedDownloadProgress(userId, libraryItemId, percent < 100 ? percent : 0);
    onProgress?.(percent);
  };
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    void navigator.storage.persist().catch(() => {});
  }
  requireActiveListener(userId);
  const priorDownload = readOfflineSnapshot(userId).downloads.find(
    (record) => record.libraryItemId === libraryItemId
  );
  if (priorDownload) {
    reportProgress(100);
    return priorDownload;
  }

  const { session } = await api.getDownloadSession(libraryItemId, signal);
  signal?.throwIfAborted();
  const tracks = session.tracks ?? [];
  if (tracks.length === 0) throw new Error('No audio tracks to download');
  if (!Array.isArray(session.chapters)) throw new Error('Chapter information is unavailable');
  if (iosListener) {
    const { totalBytes, downloadedAt } = await saveOnIOS(userId, session, reportProgress);
    return storeDownloadRecord({ book, session, totalBytes, downloadedAt, userId, reportProgress });
  }
  if (typeof caches === 'undefined') throw new Error('Cache Storage is unavailable');

  const cache = await caches.open(audioCacheName(userId));

  const trackUrls: string[] = [];
  let totalBytes = 0;
  const expectedBytes = tracks.every(track => (track.sizeBytes ?? 0) > 0)
    ? tracks.reduce((sum, track) => sum + track.sizeBytes!, 0) : 0;
  for (const [index, track] of tracks.entries()) {
    signal?.throwIfAborted();
    requireActiveListener(userId);
    const signature = encodeURIComponent(JSON.stringify(track));
    const checkpoint = await cache.match(track.streamUrl);
    let bytes = Number(checkpoint?.headers.get('Content-Length'));
    const valid = checkpoint?.headers.get('X-AudioStream-Track') === signature &&
      Number.isSafeInteger(bytes) && bytes > 0;
    if (checkpoint?.body) void checkpoint.body.cancel().catch(() => {});
    if (!valid) {
      const downloadUrl = `/api/player/download/${encodeURIComponent(libraryItemId)}/${encodeURIComponent(track.ino)}`;
      const response = await resumeTrack({
        cache,
        url: downloadUrl,
        trackUrl: track.streamUrl,
        signature,
        signal,
        requireListener: () => { signal?.throwIfAborted(); requireActiveListener(userId); },
        report: (fraction) => {
          const progress = expectedBytes
            ? (totalBytes + fraction * track.sizeBytes!) / expectedBytes
            : (index + fraction) / tracks.length;
          reportProgress(Math.max(1, Math.min(99, Math.floor(progress * 100))));
        },
      });
      const headers = new Headers({
        'Content-Type': track.mimeType || response.body.headers.get('Content-Type') || 'audio/mp4',
        'Content-Length': String(response.bytes),
        'X-AudioStream-Track': signature,
      });
      requireActiveListener(userId);
      await cache.put(track.streamUrl, new Response(response.body.body, { headers }));
      await Promise.allSettled(response.checkpoints.map((key) => cache.delete(key)));
      bytes = response.bytes;
    }
    totalBytes += bytes;
    trackUrls.push(track.streamUrl);
    reportProgress(Math.min(99, Math.floor(100 * (expectedBytes ? totalBytes / expectedBytes : (index + 1) / tracks.length))));
  }

  signal?.throwIfAborted();
  if (session.coverUrl) {
    try {
      const coverRes = await fetch(session.coverUrl, { signal, credentials: 'include', cache: 'no-store' });
      requireActiveListener(userId);
      if (coverRes.ok) await cache.put(session.coverUrl, coverRes);
    } catch {
      // Cover caching is best-effort.
    }
  }

  requireActiveListener(userId);
  if (nativeListener) await transferToAndroid(cache, userId, session);
  const record = await storeDownloadRecord({
    book, session, totalBytes, downloadedAt: Date.now(), userId, reportProgress,
  });
  if (nativeListener) await Promise.allSettled(trackUrls.map((url) => cache.delete(url)));
  return record;
}

async function storeDownloadRecord({ book, session, totalBytes, downloadedAt, userId, reportProgress }: {
  book: CatalogBook;
  session: PlaybackSession;
  totalBytes: number;
  downloadedAt: number;
  userId: string;
  reportProgress: (percent: number) => void;
}): Promise<StoredOfflineDownloadRecord> {
  const libraryItemId = session.libraryItemId;
  const record: StoredOfflineDownloadRecord = {
    mediaCacheVersion: 2,
    libraryItemId,
    book: { ...book, inLibrary: true, libraryItemId },
    session,
    trackUrls: session.tracks.map((track) => track.streamUrl),
    audioBytes: totalBytes,
    totalBytes,
    downloadedAt,
  };
  await writeOfflineDownloads(userId, (downloads) => {
    requireActiveListener(userId);
    return [record, ...downloads.filter((download) => download.libraryItemId !== libraryItemId)];
  });
  reportProgress(100);
  return record;
}

async function saveOnIOS(userId: string, session: PlaybackSession, reportProgress: (percent: number) => void) {
  const params = JSON.stringify({ item: session.libraryItemId });
  let settled = false;
  const progress = setInterval(() => {
    void fetchForListener('/android/download/progress', { method: 'POST', body: params })
      .then((response) => response.ok ? response.json() as Promise<{ percent: number }> : null)
      .then((update) => {
        requireActiveListener(userId);
        if (!settled && update?.percent) reportProgress(update.percent);
      }).catch(() => {});
  }, 750);
  try {
    const response = await fetchForListener('/android/download/save', {
      method: 'POST',
      body: JSON.stringify({ session }),
    });
    if (!response.ok) throw new Error('Could not download the audiobook');
    return await response.json() as { totalBytes: number; downloadedAt: number };
  } finally {
    settled = true;
    clearInterval(progress);
  }
}

async function transferToAndroid(
  cache: Cache, userId: string, session: PlaybackSession,
) {
  const sizes: number[] = [];
  for (const [index, track] of session.tracks.entries()) {
    const response = await cache.match(track.streamUrl);
    const reader = response?.body?.getReader();
    if (!reader) throw new Error('Could not open the downloaded audio');
    let offset = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        requireActiveListener(userId);
        for (let start = 0; start < value.length; start += 64 * 1024) {
          const part = value.subarray(start, start + 64 * 1024);
          let binary = '';
          for (const byte of part) binary += String.fromCharCode(byte);
          const result = await fetchForListener('/android/download/chunk', {
            method: 'POST',
            body: JSON.stringify({ item: session.libraryItemId, index, offset, bytes: btoa(binary) }),
          });
          if (!result.ok) throw new Error('Could not store Android audio');
          offset += part.length;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    sizes.push(offset);
  }
  const result = await fetchForListener('/android/download/complete', {
    method: 'POST',
    body: JSON.stringify({
      session: {
        ...session,
        tracks: session.tracks.map((track, i) => ({ ...track, sizeBytes: sizes[i] })),
      },
      sizes,
    }),
  });
  if (!result.ok) throw new Error('Could not finish the Android download');
}

function pausedDownloadKey(userId: string, libraryItemId: string): string {
  return `audiostream:download-progress:${JSON.stringify([userId, libraryItemId])}`;
}

export function getPausedDownloadProgress(userId: string, libraryItemId: string): number {
  try {
    return Number(localStorage.getItem(pausedDownloadKey(userId, libraryItemId))) || 0;
  } catch {
    return 0;
  }
}

function setPausedDownloadProgress(userId: string, libraryItemId: string, percent: number): void {
  try {
    const key = pausedDownloadKey(userId, libraryItemId);
    if (percent > 0) localStorage.setItem(key, String(percent));
    else localStorage.removeItem(key);
  } catch {
    // An unavailable local mirror does not prevent media checkpoints.
  }
}

export function removeDownloadedItem(
  userId: string,
  libraryItemId: string
): Promise<OfflineDownloadRecord[]> {
  return serializeMediaWrite(userId, libraryItemId, () => deleteStoredLibraryItem(userId, libraryItemId));
}

async function deleteStoredLibraryItem(
  userId: string,
  libraryItemId: string
): Promise<OfflineDownloadRecord[]> {
  const snap = readOfflineSnapshot(userId);
  const target = snap.downloads.find((d) => d.libraryItemId === libraryItemId);
  if (nativeListener) {
    const response = await fetchForListener('/android/download/remove', {
      method: 'POST',
      body: JSON.stringify({ item: libraryItemId }),
    });
    if (!response.ok) throw new Error('Could not remove the download');
  }

  const next = await writeOfflineDownloads(
    userId, (downloads) => downloads.filter((record) => record.libraryItemId !== libraryItemId)
  );
  setPausedDownloadProgress(userId, libraryItemId, 0);

  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(audioCacheName(userId));
      if (target) {
        await Promise.allSettled([
          ...target.trackUrls.map((url) => cache.delete(url)),
          ...(target.ebooks ?? []).map(({ item }) => removeEbook(userId, libraryItemId, item)),
        ]);
        if (target.session.coverUrl) {
          await cache.delete(target.session.coverUrl);
        }
      }
    } catch {
      // Ignore cache deletion errors
    }
  }

  return next.downloads;
}

export function getOfflinePlaybackSession(
  userId: string,
  libraryItemId: string
): PlaybackSession | null {
  const snap = readOfflineSnapshot(userId);
  const record = snap.downloads.find((d) => d.libraryItemId === libraryItemId);
  if (!record) return null;

  const accepted = snap.playbackPositions?.[libraryItemId];
  const pending = readOfflineMutations(userId)
    .filter((mutation) =>
      'libraryItemId' in mutation && mutation.type !== 'book_speed' && mutation.libraryItemId === libraryItemId &&
      (mutation.type !== 'playback_close' || mutation.checkpoint !== undefined)
    )
    .sort((a, b) => b.timestamp - a.timestamp)[0];
  const homeProgress = snap.home?.continueListening.find(
    (item) => item.id === libraryItemId
  )?.progress;
  const confirmed = accepted && accepted.lastUpdate >= (homeProgress?.lastUpdate ?? 0)
    ? accepted
    : homeProgress;
  let currentTime = confirmed?.currentTime ?? record.session.currentTime;
  let positionLastUpdate = confirmed?.lastUpdate ?? 0;
  let positionChangedAt = confirmed && 'changedAt' in confirmed ? confirmed.changedAt : positionLastUpdate;
  if (pending && pending.timestamp > positionChangedAt) {
    positionChangedAt = pending.timestamp;
    positionLastUpdate = pending.timestamp;
    if (pending.type === 'playback_progress') currentTime = pending.isFinished ? 0 : pending.currentTime;
    if (pending.type === 'playback_close' && pending.checkpoint) currentTime = pending.checkpoint.isFinished ? 0 : pending.checkpoint.currentTime;
    if (pending.type === 'reset_progress') currentTime = 0;
    if (pending.type === 'mark_finished') currentTime = record.session.duration;
  }

  const session: PlaybackSession = {
    ...record.session,
    sessionId: `offline-${libraryItemId}`,
    currentTime: isAtPlaybackEnd(currentTime, record.session.duration) ? 0 : currentTime,
    positionUpdatedAt: positionLastUpdate,
    positionChangedAt,
    positionLastUpdate,
  };
  for (const ebook of record.ebooks ?? []) {
    const match = offlineProjection(userId, ebook, session);
    const volume = ebook.item.volume;
    if (match?.position.kind !== 'text' || match.time == null || match.position.changedAt <= (session.positionChangedAt ?? 0) ||
        (volume && (match.time < volume.start || match.time >= volume.end))) continue;
    session.positionChangedAt = match.position.changedAt;
    session.currentTime = match.time;
    if (nativeListener) session.passageTime = match.time;
  }
  return session;
}

export async function getOfflineStorageEstimate(
  downloads: OfflineDownloadRecord[]
): Promise<{ totalBytes: number; downloadCount: number }> {
  const totalBytes = downloads.reduce((sum, d) => sum + (d.totalBytes || 0), 0);
  return {
    totalBytes,
    downloadCount: downloads.length,
  };
}
