import { projectPassage, type DownloadedEbook, type EbookImport, type PassagePosition, type PlaybackSession } from '@audiostream/shared';
import { api, ApiError } from '../api';
import {
  enqueueOfflineMutation, readOfflineMutations, readOfflineSnapshot, writeOfflineMutations,
  writeReadingPosition, type ReadingChange,
} from './offlineStore';

const key = (item: EbookImport) => JSON.stringify(['reading', item.book.id, item.asset?.revision]);

export function localReading(user: string, item: EbookImport) {
  const id = key(item);
  const pending = readOfflineMutations(user).find((m) => m.id === id);
  const saved = readOfflineSnapshot(user).readingPositions?.[id];
  return pending?.type === 'reading_progress' && pending.timestamp > (saved?.changedAt ?? 0)
    ? pending.point : saved;
}

export function queueReading(user: string, item: EbookImport, point: PassagePosition) {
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
      const { position, retryMirror } = await api.passageCheckpoint(change.bookId, change.revision, change.point, true, user);
      if (!position || position.changedAt < change.timestamp || retryMirror) return;
      await writeReadingPosition(user, change.id, position);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 400 && error.message.startsWith('A current paired ebook'))) return;
      await writeReadingPosition(user, change.id, change.point);
    }
    writeOfflineMutations(user, readOfflineMutations(user).filter((m) =>
      m.id !== change.id || m.timestamp !== change.timestamp));
  };
  const task = send().finally(() => sending.delete(version));
  sending.set(version, task);
  return task;
}

export function rememberPassage(user: string, item: EbookImport, point: PassagePosition) {
  return writeReadingPosition(user, key(item), point);
}

export function offlineProjection(user: string, book: DownloadedEbook, session: PlaybackSession, live?: PassagePosition) {
  let point = localReading(user, book.item);
  if (live && live.changedAt > (point?.changedAt ?? 0)) point = live;
  if ((session.positionChangedAt ?? 0) > (point?.changedAt ?? 0)) {
    point = { kind: 'audio', value: session.currentTime, changedAt: session.positionChangedAt! };
  }
  if (!point) return null;
  const text = point.kind === 'text';
  const mapped = projectPassage(book.anchors, point.value, text ? 'word' : 'time');
  return { position: point, word: text ? point.value : mapped === null ? null : Math.round(mapped),
    time: text ? mapped : point.value };
}
