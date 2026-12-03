import type {
  CatalogBook,
  OfflineDownloadRecord,
  PlaybackSession,
} from '@audiostream/shared';
import { api } from '../api';
import {
  getLastKnownUser,
  readOfflineMutations,
  readOfflineSnapshot,
  writeOfflineSnapshot,
  type StoredOfflineDownloadRecord,
} from './offlineStore';
import { offlineStorage } from './storageContract';

function audioCacheName(userId: string): string {
  return `${offlineStorage.AUDIO_CACHE_PREFIX}${userId}`;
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
  onProgress?: (percent: number) => void
): Promise<OfflineDownloadRecord> {
  return serializeMediaWrite(userId, libraryItemId, () =>
    storeLibraryItem(userId, book, libraryItemId, onProgress)
  );
}

async function storeLibraryItem(
  userId: string,
  book: CatalogBook,
  libraryItemId: string,
  onProgress?: (percent: number) => void
): Promise<OfflineDownloadRecord> {
  onProgress?.(5);
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    void navigator.storage.persist().catch(() => {});
  }
  requireActiveListener(userId);
  const { session } = await api.getDownloadSession(libraryItemId);
  const tracks = session.tracks ?? [];
  if (tracks.length === 0) {
    throw new Error('No audio tracks to download');
  }

  const trackUrls: string[] = [];
  let totalBytes = 0;
  if (typeof caches === 'undefined') {
    throw new Error('Cache Storage is unavailable');
  }
  const cache = await caches.open(audioCacheName(userId));
  const priorDownload = readOfflineSnapshot(userId).downloads.find(
    (record) => record.libraryItemId === libraryItemId && record.mediaCacheVersion === 2
  );
  const previousEntries = new Map<string, Response | undefined>();
  async function putMedia(url: string, response: Response): Promise<void> {
    if (!previousEntries.has(url)) {
      const published = priorDownload?.trackUrls.includes(url) || priorDownload?.session.coverUrl === url;
      previousEntries.set(url, published ? await cache.match(url) : undefined);
    }
    await cache.put(url, response);
  }

  let record: StoredOfflineDownloadRecord;
  try {
    for (const [i, track] of tracks.entries()) {
      const downloadUrl = `/api/player/download/${encodeURIComponent(libraryItemId)}/${encodeURIComponent(track.ino)}`;
      requireActiveListener(userId);
      const res = await fetch(downloadUrl, {
        credentials: 'include',
        cache: 'no-store',
      });
      requireActiveListener(userId);
      if (res.status !== 200) {
        throw new Error(`Download failed (${res.status})`);
      }

      const contentLength = res.headers.get('content-length');
      const blob = await res.blob();
      if (blob.size === 0 || (contentLength !== null && Number(contentLength) !== blob.size)) {
        throw new Error('Download size did not match the expected audio size');
      }
      totalBytes += blob.size;

      const headers = new Headers({
        'Content-Type': track.mimeType || res.headers.get('Content-Type') || 'audio/mp4',
        'Content-Length': String(blob.size),
      });
      requireActiveListener(userId);
      await putMedia(track.streamUrl, new Response(blob, { status: 200, headers }));
      trackUrls.push(track.streamUrl);
      onProgress?.(Math.round(((i + 1) / tracks.length) * 90) + 5);
    }

    requireActiveListener(userId);
    if (session.coverUrl) {
      try {
        const coverRes = await fetch(session.coverUrl, {
          credentials: 'include',
          cache: 'no-store',
        });
        requireActiveListener(userId);
        if (coverRes.ok) {
          await putMedia(session.coverUrl, coverRes);
        }
      } catch {
        // Cover caching is best-effort.
      }
    }

    requireActiveListener(userId);
    record = {
      mediaCacheVersion: 2,
      libraryItemId,
      book: { ...book, inLibrary: true, libraryItemId },
      session,
      trackUrls,
      totalBytes,
      downloadedAt: Date.now(),
    };

    const snap = readOfflineSnapshot(userId);
    const nextDownloads = [
      record,
      ...snap.downloads.filter((d) => d.libraryItemId !== libraryItemId),
    ];
    await writeOfflineSnapshot(userId, { downloads: nextDownloads });
  } catch (error) {
    await Promise.allSettled(
      Array.from(previousEntries, ([url, previous]) =>
        previous ? cache.put(url, previous) : cache.delete(url)
      )
    );
    throw error;
  }
  onProgress?.(100);
  return record;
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

  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(audioCacheName(userId));
      if (target) {
        await Promise.all(target.trackUrls.map((url) => cache.delete(url)));
        if (target.session.coverUrl) {
          await cache.delete(target.session.coverUrl);
        }
      }
    } catch {
      // Ignore cache deletion errors
    }
  }

  const nextDownloads = readOfflineSnapshot(userId).downloads.filter(
    (d) => d.libraryItemId !== libraryItemId
  );
  await writeOfflineSnapshot(userId, { downloads: nextDownloads });
  return nextDownloads;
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
    .filter((mutation) => 'libraryItemId' in mutation && mutation.libraryItemId === libraryItemId)
    .sort((a, b) => b.timestamp - a.timestamp)[0];
  const homeProgress = snap.home?.continueListening.find(
    (item) => item.id === libraryItemId
  )?.progress;
  let currentTime = (accepted && accepted.lastUpdate >= (homeProgress?.lastUpdate ?? 0))
    ? accepted.currentTime
    : homeProgress?.currentTime ?? record.session.currentTime;
  if (pending && pending.timestamp > (accepted?.changedAt ?? 0)) {
    if (pending.type === 'playback_progress') currentTime = pending.currentTime;
    if (pending.type === 'reset_progress') currentTime = 0;
    if (pending.type === 'mark_finished') currentTime = record.session.duration;
  }

  return {
    ...record.session,
    sessionId: `offline-${libraryItemId}`,
    currentTime,
  };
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
