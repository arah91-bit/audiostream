import { ClearQueue } from './ConfirmDialog';
import type { CatalogBook, PlayQueueItem } from '@audiostream/shared';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { checkAudio } from '../offline/downloadCheck';
import { setLastKnownUser, type StoredOfflineDownloadRecord } from '../offline/offlineStore';
import { PlayQueueList } from './PlayQueueList';
import { SavedView } from './SavedView';
import { SettingsView } from './SettingsView';

const user = { id: 'listener', type: 'user', username: 'Lee' } as const;
const title = 'An exceptionally long title • Volume 1';
const edition = {
  primaryAsin: 'B123456789', asins: ['B123456789'], title, narrators: [],
  isGraphicAudio: false, isUnabridged: true, isUsaRegion: true, releaseDate: null,
  minutes: 12, partCount: 1, coverUrl: null, libraryItemId: 'first',
};
const book: CatalogBook = {
  id: 'first', libraryItemId: 'first', title, inLibrary: true, authors: ['Taylor Short'],
  subtitle: null, series: [], summary: null, coverUrl: null, defaultEdition: edition, editions: [edition],
};
const track = { index: 0, startOffset: 0, duration: 720, ino: 'recording', streamUrl: '/stream', mimeType: 'audio/mpeg' };
const download: StoredOfflineDownloadRecord = {
  mediaCacheVersion: 2, book, libraryItemId: 'first', totalBytes: 100, downloadedAt: 1, trackUrls: [track.streamUrl],
  session: {
    sessionId: 'session', libraryItemId: 'first', title, authorName: 'Taylor Short', currentTime: 0,
    narratorName: null, coverUrl: "/icon.svg", chapters: [], duration: 720, tracks: [track],
  },
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function mockFile(size: number) {
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation(type =>
    type === 'audio/mpeg' ? 'probably' : '');
  const match = vi.fn(async () => new Response(new Uint8Array(size), { headers: { 'Content-Length': String(size) } }));
  vi.stubGlobal('caches', { open: async () => ({ match }) });
}

it('checks file lengths, browser codec support and native copies separately', async () => {
  mockFile(100);
  const signal = new AbortController().signal;
  const check = (copy: StoredOfflineDownloadRecord) => checkAudio(user.id, copy, undefined, signal);
  expect(await check(download)).toBe('ready');
  expect(await check({ ...download, totalBytes: 450, audioBytes: 100 })).toBe('ready');
  expect(await check({ ...download, totalBytes: 101 })).toBe('missing');
  expect(await check({ ...download, session: {
    ...download.session, tracks: [{ ...track, mimeType: 'audio/unsupported' }],
  } })).toBe('unsupported');
  expect(await checkAudio(user.id, download, new Map(), signal)).toBe('missing');
  const native = new Map([['first', { session: download.session, totalBytes: 100 }]]);
  expect(await checkAudio(user.id, download, native, signal)).toBe('ready');
});

it('filters Saved to local books and explains a damaged copy', async () => {
  await setLastKnownUser(user);
  mockFile(5);
  const actions = userEvent.setup();
  const remove = vi.fn();
  render(<SavedView items={[]} downloads={[download]} onSelectBook={vi.fn()} isOnline={false}
    onToggleSave={vi.fn()} onPlayLibraryItem={vi.fn()} onRemoveDownload={remove} onDismissGrab={vi.fn()} />);
  await actions.click(screen.getByRole('button', { name: 'Downloads (1)' }));
  expect(screen.queryByRole('heading', { name: /Play Queue/ })).toBeNull();
  expect(screen.getByText(title)).toBeInTheDocument();
  expect(await screen.findByText(/Incomplete audio/)).toBeInTheDocument();
  expect(screen.getByRole('button', {name: 'Stream ' + title})).toBeDisabled();
  await actions.click(screen.getByRole('button', { name: 'Remove download for ' + title }));
  expect(remove).toHaveBeenCalledWith('first');
});

it('announces the title and position when a listener uses the keyboard to reorder', async () => {
  const entry: PlayQueueItem = { book, edition, source: 'manual', addedAt: 1 };
  const next = { ...entry, book: { ...book, id: 'second', title: 'Next' } };
  const actions = userEvent.setup();
  const reorder = vi.fn();
  render(<PlayQueueList queue={[entry, next]} onReorderQueue={reorder} />);
  await actions.click(screen.getByRole('button', { name: 'Edit queue' }));
  screen.getByRole('button', { name: 'Drag to reorder Next' }).focus();
  await actions.keyboard('{ArrowUp}');
  expect(reorder).toHaveBeenCalledWith([next, entry]);
  expect(screen.getByRole('status')).toHaveTextContent('Next moved to position 1 of 2.');
});

it('uses the reconciliation timestamp, marks the selected speed and disables offline sync', () => {
  const now = Date.now();
  render(<SettingsView user={user} preferences={{ theme: 'light', defaultSpeed: 1.25, skipBackSeconds: 15,
    skipForwardSeconds: 30, updatedAt: 1 }} syncing={false} pendingSyncCount={2} isOnline={false}
    lastSyncedAt={now} onUpdatePreferences={vi.fn()} onSyncNow={vi.fn()} onLogout={vi.fn()} />);
  const group = screen.getByRole('group', { name: 'Default Playback Speed' });
  expect(within(group).getByRole('button', { name: '1.25x', pressed: true }).querySelector('svg')).toBeTruthy();
  expect(screen.getByRole('status')).toHaveTextContent(new Date(now).getFullYear().toString());
  expect(screen.getByRole('status')).toHaveTextContent('2 pending changes');
  expect(screen.getByRole('button', { name: 'Sync Now' })).toBeDisabled();
});

it('confirms the number of books, cancels safely and can undo clearing the queue', async () => {
  const queue: PlayQueueItem[] = [
    { book, edition, source: 'manual', addedAt: 1 },
    { book: { ...book, id: 'second' }, edition, source: 'manual', addedAt: 2 },
  ];
  const actions = userEvent.setup();
  const clear = vi.fn();
  const restore = vi.fn();
  const { rerender } = render(<ClearQueue queue={queue} clear={clear} restore={restore} />);
  const opener = screen.getByRole('button', { name: 'Clear queue' });
  await actions.click(opener);
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  expect(screen.getByRole('dialog')).toHaveAccessibleDescription(/Remove 2 books/);
  await actions.keyboard('{Escape}');
  expect(opener).toHaveFocus();
  expect(clear).not.toHaveBeenCalled();
  await actions.click(opener);
  await actions.click(screen.getByRole('button', { name: 'Clear all' }));
  expect(clear).toHaveBeenCalledOnce();
  rerender(<ClearQueue queue={[]} clear={clear} restore={restore} />);
  await actions.click(screen.getByRole('button', { name: 'Undo clear' }));
  expect(restore).toHaveBeenCalledWith(queue);
  expect(screen.queryByRole('button', { name: 'Undo clear' })).toBeNull();
});

it('opens Details on the actual device copy when the catalog defaults to a different edition', async () => {
  await setLastKnownUser(user);
  mockFile(100);
  const actions = userEvent.setup();
  const selected = vi.fn();
  const alternate = { ...edition, libraryItemId: 'second', primaryAsin: 'B987654321', narrators: ['Alex'] };
  const copy = { ...download, libraryItemId: 'second', book: { ...book, editions: [edition, alternate] },
    session: { ...download.session, libraryItemId: 'second' } };
  render(<SavedView items={[]} downloads={[copy]} onSelectBook={selected}
    onToggleSave={vi.fn()} onPlayLibraryItem={vi.fn()} onDismissGrab={vi.fn()} />);
  await actions.click(screen.getByRole('button', { name: 'Downloads (1)' }));
  await actions.click(screen.getByText(title));
  expect(selected).toHaveBeenCalledWith(expect.objectContaining({ defaultEdition: alternate }));
});
