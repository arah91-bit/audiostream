import { nativeListener, fetchForListener, iosListener } from '../androidListener';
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
  writeOfflineDownloads,
  writeOfflinePlaybackPosition,
  type StoredOfflineDownloadRecord,
} from './offlineStore';
import { resumeFromReader } from './readingSync';
import { saveEbook, removeEbook } from './ebookDownload';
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
  options?: { repair?: boolean; signal?: AbortSignal; replaceText?: boolean }
): Promise<OfflineDownloadRecord> {
  return serializeMediaWrite(userId, libraryItemId, async () => {
    const audio = await storeLibraryItem(userId, book, libraryItemId, (pct) => onProgress?.(Math.min(99, pct)), undefined, options);
    try {
      if (audio.ebook && !options?.replaceText) return audio;
      requireActiveListener(userId);
      const { items } = await api.ebooks();
      const ready = items.filter((item) => item.status === 'ready' && item.asset);
      const ebook = ready.find(({ book }) => matchesAudio(book, libraryItemId))
        ?? ready.find((item) => item.book.id === book.id);
      if (!ebook) return audio;
      requireActiveListener(userId);
      const bytes = await saveEbook(userId, libraryItemId, ebook, audio.session.audioRevision);
      const record = { ...audio, ebook, totalBytes: ((audio as StoredOfflineDownloadRecord).audioBytes ?? audio.totalBytes) + bytes };
      try {
        await writeOfflineDownloads(userId, (downloads) => {
          requireActiveListener(userId);
          return downloads.map((entry) => entry.libraryItemId === libraryItemId ? record : entry);
        });
      } catch (error) {
        await removeEbook(userId, libraryItemId, ebook);
        throw error;
      }
      return record;
    } catch {
      // Audio is already durable. Keep it playable and allow an ebook-only retry.
      requireActiveListener(userId);
      return audio;
    } finally {
      onProgress?.(100);
    }
  });
}

// Reserve the budget across tabs before starting a transfer. Manual downloads
// still count towards the limit, and only explicit user actions remove files.
export async function downloadAutomaticAudio(
  userId: string,
  book: CatalogBook,
  libraryItemId: string,
  limit: number,
  onProgress: (percent: number) => void,
): Promise<OfflineDownloadRecord | null> {
  const prepare = () => serializeMediaWrite(userId, libraryItemId, async () => {
    requireActiveListener(userId);
    const prior = readOfflineSnapshot(userId).downloads.find(entry => entry.libraryItemId === libraryItemId);
    if (prior) return prior;
    const { session } = await api.getDownloadSession(libraryItemId);
    requireActiveListener(userId);
    const snapshot = readOfflineSnapshot(userId);
    if (snapshot.automaticAudioLimit !== limit || !Number.isSafeInteger(limit) || limit <= 0) return null;
    const used = snapshot.downloads.reduce((total, download) => total + download.totalBytes, 0);
    let needed = 0;
    for (const track of session.tracks) {
      const bytes = track.sizeBytes;
      if (!bytes || !Number.isSafeInteger(bytes) || bytes < 0) return null;
      needed += bytes;
    }
    if (!needed || !Number.isSafeInteger(used + needed) || used + needed > limit) return null;
    // An optional ebook's size is unknown. Offer it separately through Add ebook.
    return storeLibraryItem(userId, book, libraryItemId, onProgress, session);
  });
  return navigator.locks
    ? await navigator.locks.request('audiostream:automatic:' + userId, prepare)
    : prepare();
}

export function matchesAudio(book: CatalogBook, id: string) {
  return book.libraryItemId === id || book.defaultEdition.libraryItemId === id ||
    book.editions.some((edition) => edition.libraryItemId === id);
}

async function storeLibraryItem(
  userId: string,
  book: CatalogBook,
  libraryItemId: string,
  onProgress?: (percent: number) => void,
  prepared?: PlaybackSession,
  options?: { repair?: boolean; signal?: AbortSignal },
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
  if (priorDownload && !options?.repair) {
    reportProgress(100);
    return priorDownload;
  }

  const session = prepared ?? (await api.getDownloadSession(libraryItemId)).session;
  options?.signal?.throwIfAborted();
  if (session.libraryItemId !== libraryItemId) throw new Error('Recording changed during download');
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
  for (const [index, track] of tracks.entries()) {
    requireActiveListener(userId);
    const signature = encodeURIComponent(JSON.stringify(track));
    const checkpoint = await cache.match(track.streamUrl);
    let bytes = Number(checkpoint?.headers.get('Content-Length'));
    options?.signal?.throwIfAborted();
    const valid = checkpoint?.status === 200 && (!track.sizeBytes || bytes === track.sizeBytes) && checkpoint?.headers.get('X-AudioStream-Track') === signature &&
      Number.isSafeInteger(bytes) && bytes > 0;
    if (checkpoint?.body) void checkpoint.body.cancel().catch(() => {});
    if (!valid) {
      const downloadUrl = `/api/player/download/${encodeURIComponent(libraryItemId)}/${encodeURIComponent(track.ino)}`;
      const response = await resumeTrack({
        signal: options?.signal,
        cache,
        url: downloadUrl,
        trackUrl: track.streamUrl,
        signature,
        requireListener: () => requireActiveListener(userId),
        report: (fraction) => reportProgress(Math.max(1, Math.floor(((index + fraction) / tracks.length) * 99))),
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
    reportProgress(Math.floor(((index + 1) / tracks.length) * 99));
  }

  if (session.coverUrl) {
    try {
      const coverRes = await fetch(session.coverUrl, { credentials: 'include', cache: 'no-store' });
      requireActiveListener(userId);
      if (coverRes.ok) await cache.put(session.coverUrl, coverRes);
    } catch {
      // Cover caching is best-effort.
    }
  }

  requireActiveListener(userId);
  options?.signal?.throwIfAborted();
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
    const previous = downloads.find(item => item.libraryItemId === libraryItemId);
    // Audio repairs must not discard a working companion book.
    if (previous?.ebook) {
      record.ebook = previous.ebook;
      record.totalBytes += Math.max(0, previous.totalBytes - (previous.audioBytes ?? previous.totalBytes));
    }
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
          target.session.coverUrl && cache.delete(target.session.coverUrl),
          target.ebook && removeEbook(userId, libraryItemId, target.ebook),
        ]);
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
    .filter((mutation) => 'libraryItemId' in mutation && mutation.libraryItemId === libraryItemId)
    .sort((a, b) => b.timestamp - a.timestamp)[0];
  const homeProgress = snap.home?.continueListening.find(
    (item) => item.id === libraryItemId
  )?.progress;
  const confirmed = accepted && accepted.lastUpdate >= (homeProgress?.lastUpdate ?? 0)
    ? accepted
    : homeProgress;
  let currentTime = confirmed?.currentTime ?? record.session.currentTime;
  let positionLastUpdate = confirmed?.lastUpdate ?? record.session.positionLastUpdate ?? 0;
  let positionChangedAt = confirmed && 'changedAt' in confirmed ? confirmed.changedAt : positionLastUpdate;
  if ((record.session.positionChangedAt ?? 0) > positionChangedAt) {
    currentTime = record.session.currentTime;
    positionChangedAt = record.session.positionChangedAt!;
  }
  if (pending && pending.timestamp > positionChangedAt) {
    positionChangedAt = pending.timestamp;
    positionLastUpdate = pending.timestamp;
    if (pending.type === 'playback_progress') currentTime = pending.currentTime;
    if (pending.type === 'reset_progress') currentTime = 0;
    if (pending.type === 'mark_finished') currentTime = record.session.duration;
  }

  const session = {
    ...record.session,
    fromReader: false,
    sessionId: `offline-${libraryItemId}`,
    currentTime,
    positionChangedAt,
    positionLastUpdate,
  };
  return record.ebook ? resumeFromReader(userId, record.ebook, session) : session;
}

// Give a recent cross-device rewind a brief chance to arrive. A slow or
// unreachable server must never hold up a verified download or seek it mid-play.
export async function reconcileDownloadedSession(
  userId: string, downloaded: PlaybackSession, online: Promise<{ session: PlaybackSession }>,
): Promise<PlaybackSession> {
  const itemId = downloaded.libraryItemId;
  const refreshed = online.then(({ session }) => {
    if (session.libraryItemId !== itemId || getLastKnownUser()?.id !== userId) return downloaded;
    const local = getOfflinePlaybackSession(userId, itemId);
    if (!local) return session;
    // Never transfer offsets between different cuts of the same book.
    if (local.audioRevision && session.audioRevision && local.audioRevision !== session.audioRevision) return session;
    if (local.duration !== session.duration || local.tracks.length !== session.tracks.length) return session;
    const changedAt = session.positionChangedAt ?? session.positionLastUpdate ?? 0;
    if (changedAt <= (local.positionChangedAt ?? 0)) return local;
    const lastUpdate = session.positionLastUpdate ?? changedAt;
    void writeOfflinePlaybackPosition(userId, itemId, { currentTime: session.currentTime, lastUpdate, changedAt });
    return { ...local, currentTime: session.currentTime, positionChangedAt: changedAt,
      positionLastUpdate: lastUpdate, fromReader: session.fromReader };
  }).catch(() => downloaded);
  let timer: number | undefined;
  const fallback = new Promise<PlaybackSession>(resolve => {
    timer = window.setTimeout(() => resolve(downloaded), 150);
  });
  try {
    return await Promise.race([refreshed, fallback]);
  } finally {
    window.clearTimeout(timer);
  }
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
