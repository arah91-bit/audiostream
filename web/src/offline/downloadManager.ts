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

async function requestPersistentStorage(): Promise<void> {
  try {
    await navigator.storage?.persist?.();
  } catch {
    // Offline downloads still work without persistent storage.
  }
}

export async function downloadLibraryItem(
  userId: string,
  book: CatalogBook,
  libraryItemId: string,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal
): Promise<OfflineDownloadRecord> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const downloadSignal = controller.signal;
  const previousEntries = new Map<string, Response | undefined>();
  let cache: Cache | undefined;

  try {
    void requestPersistentStorage();
    onProgress?.(0);
    const { session } = await api.getDownloadSession(libraryItemId, downloadSignal);
    const tracks = session.tracks ?? [];
    if (tracks.length === 0) {
      throw new Error('No audio tracks to download');
    }

    cache = await caches.open(AUDIO_CACHE_NAME);
    const trackUrls: string[] = [];
    let totalBytes = 0;
    let lastPercent = 0;
    const estimatedSizes = tracks.map(({ sizeBytes, duration }) =>
      sizeBytes != null && Number.isSafeInteger(sizeBytes) && sizeBytes > 0
        ? sizeBytes
        : Math.max(1, Math.round((duration || 0) * 16000))
    );
    let estimatedTotal = estimatedSizes.reduce((sum, size) => sum + size, 0);

    function reportProgress(bytes: number) {
      const percent = Math.min(99, Math.floor((bytes / estimatedTotal) * 100));
      if (percent > lastPercent) {
        lastPercent = percent;
        onProgress?.(percent);
      }
    }

    for (const [index, track] of tracks.entries()) {
      downloadSignal.throwIfAborted();
      const downloadUrl = `/api/player/download/${encodeURIComponent(libraryItemId)}/${encodeURIComponent(track.ino)}`;
      const res = await fetch(downloadUrl, { credentials: 'include', signal: downloadSignal });
      if (res.status !== 200 || !res.body) {
        throw new Error(`Download failed (${res.status})`);
      }

      const contentLength = res.headers.get('Content-Length');
      const expectedBytes = contentLength === null ? null : Number(contentLength);
      if (contentLength !== null && (!/^\d+$/.test(contentLength) || !Number.isSafeInteger(expectedBytes))) {
        throw new Error('Invalid download size');
      }
      const estimatedBytes = expectedBytes ?? estimatedSizes[index];
      estimatedTotal += estimatedBytes - estimatedSizes[index];
      previousEntries.set(track.streamUrl, await cache.match(track.streamUrl));

      let receivedBytes = 0;
      const body = res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, stream) {
            receivedBytes += chunk.byteLength;
            reportProgress(totalBytes + receivedBytes);
            stream.enqueue(chunk);
          },
          flush() {
            // Cache.put commits only after the response body closes successfully.
            if (receivedBytes === 0 || (expectedBytes !== null && receivedBytes !== expectedBytes)) {
              throw new Error('Download size did not match the expected audio size');
            }
          },
        }),
        { signal: downloadSignal }
      );
      const headers = new Headers({
        'Content-Type': track.mimeType || res.headers.get('Content-Type') || 'audio/mp4',
      });
      if (contentLength !== null) headers.set('Content-Length', contentLength);
      await cache.put(track.streamUrl, new Response(body, { headers }));
      estimatedTotal += receivedBytes - estimatedBytes;
      totalBytes += receivedBytes;
      trackUrls.push(track.streamUrl);
      reportProgress(totalBytes);
    }

    if (session.coverUrl) {
      try {
        const coverRes = await fetch(session.coverUrl, {
          credentials: 'include',
          signal: downloadSignal,
        });
        if (coverRes.ok) {
          previousEntries.set(session.coverUrl, await cache.match(session.coverUrl));
          await cache.put(session.coverUrl, coverRes);
        }
      } catch {
        // Cover caching is best-effort.
      }
    }

    downloadSignal.throwIfAborted();
    const record: OfflineDownloadRecord = {
      libraryItemId,
      book: { ...book, inLibrary: true, libraryItemId },
      session,
      trackUrls,
      totalBytes,
      downloadedAt: Date.now(),
    };
    const snap = readOfflineSnapshot(userId);
    writeOfflineSnapshot(userId, {
      downloads: [record, ...snap.downloads.filter((d) => d.libraryItemId !== libraryItemId)],
    });
    onProgress?.(100);
    return record;
  } catch (error) {
    controller.abort();
    const audioCache = cache;
    if (audioCache) {
      await Promise.allSettled(
        Array.from(previousEntries, ([url, previous]) =>
          previous ? audioCache.put(url, previous) : audioCache.delete(url)
        )
      );
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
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

  const queued = readOfflineMutations(userId)
    .filter((mutation) => 'libraryItemId' in mutation && mutation.libraryItemId === libraryItemId)
    .sort((left, right) => left.timestamp - right.timestamp)
    .at(-1);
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
