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
  type StoredDownload,
} from './offlineStore';

// Keep this prefix in sync with the service worker.
const AUDIO_CACHE_PREFIX = 'audiostream-audio-v2:';

function audioCacheName(userId: string): string {
  return `${AUDIO_CACHE_PREFIX}${userId}`;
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

export async function downloadLibraryItem(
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
  const trackUrls: string[] = [];
  let totalBytes = 0;

  const cache =
    typeof caches !== 'undefined' ? await caches.open(audioCacheName(userId)) : null;

  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    const downloadUrl = `/api/player/download/${encodeURIComponent(libraryItemId)}/${encodeURIComponent(track.ino)}`;
    requireActiveListener(userId);
    const res = await fetch(downloadUrl, {
      credentials: 'include',
      cache: 'no-store',
    });
    requireActiveListener(userId);
    if (!res.ok) {
      throw new Error(`Download failed (${res.status})`);
    }
    const contentLengthHeader = res.headers.get('content-length');
    const parsedLen = contentLengthHeader ? Number(contentLengthHeader) : 0;
    const blob = await res.blob();
    const byteSize =
      blob.size > 0
        ? blob.size
        : Number.isFinite(parsedLen) && parsedLen > 0
          ? parsedLen
          : Math.round((track.duration || 0) * 16000);
    totalBytes += byteSize;

    if (cache) {
      const headers = new Headers();
      headers.set('Content-Type', track.mimeType || 'audio/mp4');
      headers.set('Content-Length', String(blob.size));
      await cache.put(
        track.streamUrl,
        new Response(blob, { status: 200, headers })
      );
    }
    trackUrls.push(track.streamUrl);
    onProgress?.(Math.round(((i + 1) / Math.max(1, tracks.length)) * 90) + 5);
  }

  // Best-effort cover caching
  requireActiveListener(userId);
  if (cache && session.coverUrl) {
    try {
      const coverRes = await fetch(session.coverUrl, {
        credentials: 'include',
        cache: 'no-store',
      });
      requireActiveListener(userId);
      if (coverRes.ok) {
        await cache.put(session.coverUrl, coverRes);
      }
    } catch {
      // Cover caching is best-effort
    }
  }

  requireActiveListener(userId);
  const record: StoredDownload = {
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
  onProgress?.(100);
  return record;
}

export async function removeDownloadedItem(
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

  // Prefer latest queued offline progress, then home continueListening snapshot
  const mutations = readOfflineMutations(userId);
  const queuedProgress = mutations.find(
    (m) =>
      m.type === 'playback_progress' && m.libraryItemId === libraryItemId
  );
  const homeMatch = snap.home?.continueListening.find(
    (item) => item.id === libraryItemId
  );
  const currentTime =
    queuedProgress && queuedProgress.type === 'playback_progress'
      ? queuedProgress.currentTime
      : (homeMatch?.progress?.currentTime ?? record.session.currentTime);

  return {
    ...record.session,
    sessionId: record.session.sessionId || `offline-${libraryItemId}`,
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
