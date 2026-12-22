import { nativeListener, fetchForListener } from '../androidListener';
import { pointAt, readingToAudio, type PassageAlignment, type EbookImport, type PlaybackSession, type ResumePoint } from '@audiostream/shared';
import { cachedAlignment } from './ebookDownload';
import { api, ApiError } from '../api';
import {
  enqueueOfflineMutation, readOfflineMutations, readOfflineSnapshot, writeOfflineMutations,
  writeOfflinePlaybackPosition, writeReadingPosition, type ReadingChange,
} from './offlineStore';

const key = (item: EbookImport) => JSON.stringify(['reading', item.book.id, item.asset?.revision]);
let lastAlignment: { user: string; alignment: PassageAlignment } | undefined;

export function localReading(user: string, item: EbookImport) {
  const id = key(item);
  const pending = readOfflineMutations(user).find((m) => m.id === id);
  const saved = readOfflineSnapshot(user).readingPositions?.[id];
  return pending?.type === 'reading_progress' && pending.timestamp > (saved?.changedAt ?? 0)
    ? pending.point : saved;
}

export function queueReading(user: string, item: EbookImport, point: ResumePoint) {
  const change: ReadingChange = {
    type: 'reading_progress', id: key(item), bookId: item.book.id,
    revision: item.asset!.revision, timestamp: point.changedAt, point,
  };
  enqueueOfflineMutation(user, change);
  return change;
}

const sending = new Map<string, Promise<void>>();

export function uploadReading(user: string, change: ReadingChange) {
  const version = JSON.stringify([user, change.id, change.timestamp]);
  const active = sending.get(version);
  if (active) return active;
  const send = async () => {
    try {
      const { reading, audio } = await api.readingProgress(change.bookId, change.revision, user, change.point);
      if (!reading || reading.changedAt < change.timestamp) return;
      await writeReadingPosition(user, change.id, reading);
      if (audio) await writeOfflinePlaybackPosition(user, audio.itemId, {
        currentTime: audio.offset, changedAt: audio.changedAt, lastUpdate: audio.lastUpdate,
      });
    } catch (error) {
      // A replaced edition cannot accept this offset. Preserve the local copy.
      if (!(error instanceof ApiError && error.status === 404 && error.message === 'Unknown ebook revision')) return;
      await writeReadingPosition(user, change.id, change.point);
    }
    writeOfflineMutations(user, readOfflineMutations(user).filter((m) =>
      m.id !== change.id || m.timestamp !== change.timestamp));
  };
  const task = send().finally(() => sending.delete(version));
  sending.set(version, task);
  return task;
}

export async function readerResume(user: string, item: EbookImport, localAudio: ResumePoint | undefined,
  signal: AbortSignal, downloadId?: string) {
  let reading = localReading(user, item);
  let audio = localAudio;
  let alignment: PassageAlignment | undefined;
  const downloaded = downloadId && readOfflineSnapshot(user).downloads.find(d => d.libraryItemId === downloadId);
  if (downloaded && downloaded.session.audioRevision) {
    alignment = await cachedAlignment(user, item, downloaded.libraryItemId, downloaded.session.audioRevision)
      .catch(() => undefined);
  }
  if (nativeListener && downloadId) {
    // Native playback can have newer checkpoints from the lock screen or a previous launch.
    const session = readOfflineSnapshot(user).downloads.find((d) => d.libraryItemId === downloadId)?.session;
    try {
      const response = await fetchForListener('/android/download/position', {
        method: 'POST', body: JSON.stringify({ item: downloadId }), signal,
      });
      const saved = await response.json();
      if (session && saved.changedAt > (audio?.changedAt ?? 0) && Number.isFinite(saved.currentTime)) {
        audio = pointAt(saved.currentTime, session.duration, saved.changedAt, session.chapters);
      }
    } catch { /* The web snapshot can still be used. */ }
  }
  if (navigator.onLine && item.asset) {
    try {
      const remote = await api.readingProgress(item.book.id, item.asset.revision, user, undefined, signal);
      if (remote.alignment?.revision === item.asset.revision && (!downloaded ||
          (remote.alignment.itemId === downloaded.libraryItemId &&
           remote.alignment.audioRevision === downloaded.session.audioRevision))) {
        alignment = remote.alignment;
      }
      if (remote.reading && remote.reading.changedAt > (reading?.changedAt ?? 0)) {
        reading = remote.reading;
        void writeReadingPosition(user, key(item), reading);
      }
      if (remote.audio && remote.audio.changedAt > (audio?.changedAt ?? 0)) {
        audio = remote.audio;
        void writeOfflinePlaybackPosition(user, remote.audio.itemId, {
          currentTime: audio.offset, changedAt: audio.changedAt, lastUpdate: remote.audio.lastUpdate,
        });
      }
    } catch { /* Open the local copy when the server is unreachable. */ }
  }
  if (!signal.aborted) lastAlignment = alignment && { user, alignment };
  return audio && audio.changedAt > (reading?.changedAt ?? 0) ? { audio, alignment } : { reading, alignment };
}

export function audioPoint(session: PlaybackSession) {
  return pointAt(session.currentTime, session.duration, session.positionChangedAt ?? 0, session.chapters);
}

export function resumeFromReader(user: string, item: EbookImport, session: PlaybackSession, latestAudio = 0) {
  const reading = localReading(user, item);
  if (!reading || reading.changedAt <= latestAudio || reading.changedAt < (session.positionChangedAt ?? 0)) return session;
  if (reading.changedAt === session.positionChangedAt) {
    // A mirrored position has the same activity time. Keep the exact matched audio offset.
    return session.sessionId.startsWith('offline-') && !session.fromReader ? { ...session, fromReader: true } : session;
  }
  const alignment = lastAlignment?.user === user ? lastAlignment.alignment : undefined;
  const time = readingToAudio(reading, session.duration, session.chapters,
    alignment && alignment.itemId === session.libraryItemId && alignment.audioRevision === session.audioRevision &&
    alignment.revision === item.asset?.revision ? alignment : undefined);
  if (time === undefined) return session;
  return { ...session, currentTime: time, positionChangedAt: reading.changedAt, fromReader: true };
}
