import { isAtPlaybackEnd } from '@audiostream/shared';
import type {
  CatalogBook,
  OfflineDownloadRecord,
  PlaybackSession,
} from '@audiostream/shared';
import { api } from '../api';
import {
  readOfflineMutations,
  readOfflineSnapshot,
  writeOfflineSnapshot,
} from './offlineStore';

export const AUDIO_CACHE_NAME = 'audiostream-audio-v1';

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
  const { session } = await api.getDownloadSession(libraryItemId);
  const tracks = session.tracks ?? [];
  const trackUrls: string[] = [];
  let totalBytes = 0;

  const cache =
    typeof caches !== 'undefined' ? await caches.open(AUDIO_CACHE_NAME) : null;

  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    const downloadUrl = `/api/player/download/${encodeURIComponent(libraryItemId)}/${encodeURIComponent(track.ino)}`;
    const res = await fetch(downloadUrl, { credentials: 'include' });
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
  if (cache && session.coverUrl) {
    try {
      const coverRes = await fetch(session.coverUrl, {
        credentials: 'include',
      });
      if (coverRes.ok) {
        await cache.put(session.coverUrl, coverRes);
      }
    } catch {
      // Cover caching is best-effort
    }
  }

  const record: OfflineDownloadRecord = {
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
  writeOfflineSnapshot(userId, { downloads: nextDownloads });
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
      const cache = await caches.open(AUDIO_CACHE_NAME);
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

  const nextDownloads = snap.downloads.filter(
    (d) => d.libraryItemId !== libraryItemId
  );
  writeOfflineSnapshot(userId, { downloads: nextDownloads });
  return nextDownloads;
}

export function getOfflinePlaybackSession(
  userId: string,
  libraryItemId: string
): PlaybackSession | null {
  const snap = readOfflineSnapshot(userId);
  const record = snap.downloads.find((d) => d.libraryItemId === libraryItemId);
  if (!record) return null;

  const queued = readOfflineMutations(userId).slice().reverse().find(
    (mutation) => 'libraryItemId' in mutation && mutation.libraryItemId === libraryItemId
  );
  const homeProgress = snap.home?.continueListening.find((item) => item.id === libraryItemId)?.progress;
  let resumeTime = record.session.currentTime;
  let positionUpdatedAt = record.session.positionUpdatedAt ?? 0;
  if (homeProgress && homeProgress.lastUpdate > positionUpdatedAt) {
    resumeTime = homeProgress.isFinished ? 0 : homeProgress.currentTime;
    positionUpdatedAt = homeProgress.lastUpdate;
  }
  if (queued && 'libraryItemId' in queued) {
    resumeTime = queued.type === 'playback_progress' && !queued.isFinished ? queued.currentTime : 0;
    positionUpdatedAt = queued.timestamp;
  }

  return {
    ...record.session,
    sessionId: `offline-${libraryItemId}`,
    positionUpdatedAt,
    currentTime: isAtPlaybackEnd(resumeTime, record.session.duration) ? 0 : resumeTime,
  };
}

export async function getOfflineStorageEstimate(
  downloads: OfflineDownloadRecord[]
): Promise<{ totalBytes: number; downloadCount: number; quotaBytes: number | null }> {
  const totalBytes = downloads.reduce((sum, d) => sum + (d.totalBytes || 0), 0);
  let quotaBytes: number | null = null;
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === 'number') {
        quotaBytes = est.quota;
      }
    } catch {
      // Ignore storage estimate failures
    }
  }
  return {
    totalBytes,
    downloadCount: downloads.length,
    quotaBytes,
  };
}
