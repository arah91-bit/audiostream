import { posix } from 'node:path';
import type { AudioBookmark, Chapter } from '@audiostream/shared';
import type { AbsRawMetadata, AbsUserProgress } from '../clients/abs.js';

type Track = { ino: string; index: number; metadata: { path: string; size: number } };
type SourceBook = {
  id: string;
  path: string;
  isFile: boolean;
  libraryId: string;
  libraryFiles?: Track[];
  media: {
    metadata: AbsRawMetadata;
    coverPath?: string;
    chapters?: Chapter[];
    tracks: Track[];
    audioFiles?: Track[];
    ebookFile?: { metadata?: { path?: string } };
    duration: number;
  };
};
interface SourceUser {
  id: string;
  username: string;
  isActive: boolean;
  isLocked?: boolean;
  permissions: {
    accessAllTags: boolean;
    accessExplicitContent: boolean;
    accessAllLibraries: boolean;
    librariesAccessible?: string[];
    download: boolean;
  };
  librariesAccessible?: string[];
  mediaProgress: AbsUserProgress[];
  bookmarks: AudioBookmark[];
}
interface History {
  id: string;
  libraryItemId: string;
  startedAt: number;
  timeListening: number;
}
export interface Snapshot {
  url: string;
  libraryId: string;
  ebookOnly?: number;
  books: {
    path: string;
    id: string;
    metadata: AbsRawMetadata;
    duration: number;
    chapters?: Chapter[];
    hasCover?: boolean;
    tracks: { filename: string; ino: string; size: number }[];
  }[];
  listeners: {
    id: string;
    username: string;
    disabled: boolean;
    allowExplicit?: boolean;
    restricted: boolean;
    positions: AbsUserProgress[];
    bookmarks: AudioBookmark[];
    history: History[];
  }[];
}

function relative(root: string, path: string) {
  const name = posix.relative(root, path);
  if (!posix.isAbsolute(path) || name.split('/').includes('..'))
    throw new Error('Media lies outside the specified source root');
  return name || '.';
}

function id(value: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new Error('Invalid source identifier');
  return value;
}

// Read-only. Limit the stored snapshot to listener data needed for this library.
// Never persist the users endpoint's tokens or send the migration key to a redirect.
export async function readSource(
  url: string,
  libraryId: string,
  sourceRoot: string,
  key: string,
): Promise<Snapshot> {
  if (!posix.isAbsolute(sourceRoot) || !key || !/^https?:\/\//.test(url))
    throw new Error('Missing source URL, absolute media root or migration key.');
  async function get<T>(path: string): Promise<T> {
    const response = await fetch(url + '/api/' + path, {
      headers: { Authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error('Unable to read ' + path + ' (HTTP ' + response.status + ')');
    return response.json() as Promise<T>;
  }
  async function pages<T extends { id: string }>(path: string, field: 'sessions' | 'results'): Promise<T[]> {
    const values: T[] = [];
    const seen = new Set<string>();
    let expected: number | undefined;
    for (let page = 0; ; page++) {
      const result = await get<{ total: number; page: number; sessions?: T[]; results?: T[] }>(
        path + '&page=' + page,
      );
      const rows = result[field];
      expected ??= result.total;
      if (
        !Number.isSafeInteger(expected) ||
        expected !== result.total ||
        result.page !== page ||
        !Array.isArray(rows)
      ) {
        throw new Error('Incomplete or changing inventory at ' + path);
      }
      for (const row of rows) {
        if (seen.has(id(row.id))) throw new Error('Duplicate identifier at ' + path);
        seen.add(row.id);
        values.push(row);
      }
      if (values.length === expected) return values;
      if (!rows.length || values.length > expected) throw new Error('Incomplete page at ' + path);
    }
  }

  const books: Snapshot['books'] = [];
  let ebookOnly = 0;
  for (const ref of await pages('libraries/' + id(libraryId) + '/items?limit=100', 'results')) {
    const book = await get<SourceBook>('items/' + ref.id + '?expanded=1');
    // Some audio libraries also contain books with just an ebook attachment.
    // Leave those at the source. Still reject broken audio and mis-scoped IDs.
    if (book.id === ref.id && book.libraryId === libraryId && book.media?.ebookFile?.metadata?.path &&
        book.media.duration === 0 && Array.isArray(book.media.tracks) && book.media.tracks.length === 0 &&
        Array.isArray(book.media.audioFiles) && book.media.audioFiles.length === 0) {
      ebookOnly++;
      continue;
    }
    if (
      book.id !== ref.id ||
      book.libraryId !== libraryId ||
      !book.media?.tracks?.length ||
      !(book.media.duration > 0) ||
      !book.media.metadata?.title
    )
      throw new Error('Missing or unreadable audio for ' + ref.id);
    const path = relative(sourceRoot, book.path);
    const audio = book.media.audioFiles ?? book.libraryFiles ?? [];
    const tracks = book.media.tracks.map((track) => ({
      filename: relative(book.isFile ? posix.dirname(book.path) : book.path, track.metadata.path),
      ino: id(
        String(track.ino ?? audio.find((file) => file.metadata.path === track.metadata.path)?.ino ?? ''),
      ),
      size: track.metadata.size,
    }));
    books.push({
      id: book.id,
      path,
      tracks,
      metadata: book.media.metadata,
      duration: book.media.duration,
      chapters: book.media.chapters,
      ...(book.media.coverPath ? { hasCover: true } : {}),
    });
  }
  const listeners: Snapshot['listeners'] = [];
  const { users } = await get<{ users: { id: string }[] }>('users');
  for (const ref of users) {
    const path = 'users/' + id(ref.id);
    const user = await get<SourceUser>(path);
    if (
      ref.id !== user.id ||
      !user.username ||
      typeof user.isActive !== 'boolean' ||
      !Array.isArray(user.mediaProgress) ||
      !Array.isArray(user.bookmarks)
    )
      throw new Error('Incomplete user record for ' + ref.id);
    const p = user.permissions;
    const accessible = user.librariesAccessible ?? p?.librariesAccessible ?? [];
    const restricted = !(
      p?.accessAllTags &&
      typeof p.accessExplicitContent === 'boolean' &&
      p.download &&
      (p.accessAllLibraries || accessible.includes(libraryId))
    );
    const history = await pages<History>(path + '/listening-sessions?itemsPerPage=100', 'sessions');
    listeners.push({
      id: user.id,
      username: user.username,
      disabled: !user.isActive || user.isLocked === true,
      allowExplicit: p?.accessExplicitContent === true,
      restricted,
      bookmarks: user.bookmarks,
      positions: user.mediaProgress,
      history,
    });
  }
  return { url, libraryId, books, listeners, ebookOnly };
}

// Use a small rendition so an external artwork directory can be retired too.
export async function sourceCover(url: string, item: string, key: string) {
  const response = await fetch(url + '/api/items/' + id(item) + '/cover?width=600', {
    headers: { Authorization: 'Bearer ' + key },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const mime = response.headers.get('content-type')?.split(';')[0] ?? '';
  if (!response.ok || !response.body || !['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 4 * 1024 * 1024) {
      await reader.cancel();
      return;
    }
    chunks.push(value);
  }
  if (size) return { mime, bytes: Buffer.concat(chunks) };
}
