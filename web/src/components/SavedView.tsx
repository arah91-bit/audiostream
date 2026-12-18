import { ClearQueue } from './ConfirmDialog';
import { ebookStatus } from '../ebookStatus';
import type { EbookImport } from '@audiostream/shared';
import { CatalogAttribution } from './CatalogAttribution';
import { useEffect, useMemo, useState } from 'react';
import {
  Bookmark,
  CheckCircle2,
  Download,
  HardDriveDownload,
  ListMusic,
  Pin,
  Play,
  Trash2,
} from 'lucide-react';
import {
  getCatalogBookProgressRatio,
  isCatalogBookDownloaded,
  matchesLibraryStatusFilter,
  sortLibraryItems,
  type CatalogBook,
  type GrabJob,
  type OfflineDownloadRecord,
  type PlayQueueItem,
  type SavedBook,
} from '@audiostream/shared';
import { formatDuration } from '../api';
import {
  DEFAULT_SAVED_VIEW_CONTROLS,
  isCollectionSort,
  readLibraryViewControls,
  writeLibraryViewControls,
  type LibraryViewControls,
} from '../libraryControls';
import { formatBytes } from '../offline/downloadManager';
import { GrabProgressBar, GrabStatusPill, isGrabInProgress } from './GrabProgress';
import { LibraryControlsBar } from './LibraryControlsBar';
import { PersonalRating } from './PersonalRating';
import { PlayQueueList } from './PlayQueueList';

import { nativeListener } from '../androidListener';
import { checkDownload, nativeCopies, type DownloadCheck } from '../offline/downloadCheck';
import { SwipeToRemove } from './SwipeToRemove';

interface SavedViewProps {
  items: SavedBook[];
  ebooks?: EbookImport[];
  onDownloadEbook?: (download: OfflineDownloadRecord) => void;
  onRead?: (item: EbookImport) => void;
  queue?: PlayQueueItem[];
  downloads?: OfflineDownloadRecord[];
  isOnline?: boolean;
  getPersonalRating?: (book: CatalogBook) => number | null;
  onPlayDownload?: (itemId: string) => void;
  onTogglePin?: (item: SavedBook) => void;
  onSelectBook: (book: CatalogBook, launcher: HTMLButtonElement) => void;
  onPlayLibraryItem: (itemId: string, preferDownload?: boolean) => void;
  onToggleSave: (book: CatalogBook) => void;
  onClearRecordingRequests?: (ids: string[]) => Promise<void>;
  onDismissGrab: (item: SavedBook, job: GrabJob) => void;
  onSelectQueueItem?: (item: PlayQueueItem, launcher: HTMLButtonElement) => void;
  onReorderQueue?: (nextQueue: PlayQueueItem[]) => void;
  onRemoveFromQueue?: (bookId: string) => void;
  onClearQueue?: () => void;
  onRemoveDownload?: (libraryItemId: string) => void;
}

function recordingRequestLabel(request: NonNullable<SavedBook['recordingRequest']>): string {
  switch (request.status) {
    case 'closed': return 'Request closed';
    case 'unavailable': return 'Recording unavailable in your library';
    case 'fulfilled': return 'Ready to play';
    default: return 'Queued for download';
  }
}

export function SavedView({
  items,
  ebooks = [],
  onRead,
  onDownloadEbook,
  queue = [],
  downloads = [],
  isOnline = true,
  getPersonalRating,
  onPlayDownload,
  onTogglePin,
  onSelectBook,
  onPlayLibraryItem,
  onToggleSave,
  onDismissGrab,
  onClearRecordingRequests,
  onSelectQueueItem,
  onReorderQueue,
  onRemoveFromQueue,
  onClearQueue,
  onRemoveDownload,
}: SavedViewProps) {
  const [controls, setControls] = useState<LibraryViewControls>(() =>
    readLibraryViewControls('saved', DEFAULT_SAVED_VIEW_CONTROLS)
  );

  function updateControls(next: LibraryViewControls) {
    setControls(next);
    writeLibraryViewControls('saved', next);
  }

  const downloadedIds = useMemo(
    () => new Set(downloads.map((d) => d.libraryItemId)),
    [downloads]
  );

  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState('');
  const [shellReady, setShellReady] = useState(false);
  const [onlyDownloads, setOnlyDownloads] = useState(false);
  const [checks, setChecks] = useState(new Map<OfflineDownloadRecord, DownloadCheck>());

  useEffect(() => {
    if (!downloads.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function checkFiles() {
      const native = await nativeCopies(signal).catch(() => null);
      for (const record of downloads) {
        if (signal.aborted) return;
        const result = await checkDownload(record, native, signal);
        if (!signal.aborted) setChecks(current => new Map(current).set(record, result));
      }
    }
    void checkFiles();
    return () => controller.abort();
  }, [downloads, isOnline]);

  useEffect(() => {
    const worker = navigator.serviceWorker;
    if (!worker) return;

    let replyPort: MessagePort | undefined;
    function checkShell() {
      replyPort?.close();
      setShellReady(false);
      if (!worker.controller) return;

      const channel = new MessageChannel();
      replyPort = channel.port1;
      channel.port1.onmessage = (event) => {
        setShellReady(event.data === true);
        channel.port1.close();
      };
      worker.controller.postMessage('audiostream:shell-ready', [channel.port2]);
    }

    worker.addEventListener('controllerchange', checkShell);
    checkShell();
    return () => {
      worker.removeEventListener('controllerchange', checkShell);
      replyPort?.close();
    };
  }, []);

  const grabItems = items.filter((item) => item.unstartedGrab !== null);
  const requestedItems = items.filter((item) => item.recordingRequest && !item.recordingRequest.hidden && !item.unstartedGrab);
  const allBookmarkedItems = useMemo(() => items.filter((item) =>
    item.isBookmarked && (!item.recordingRequest || item.recordingRequest.hidden || item.unstartedGrab)
  ), [items]);
  const displayedBookmarkedItems = useMemo(() => {
    const filtered = allBookmarkedItems.filter((item) =>
      matchesLibraryStatusFilter(item.book, controls.statusFilter, downloadedIds)
    );
    return sortLibraryItems(filtered, {
      sortBy: isCollectionSort(controls.sortBy) ? 'recently-added' : controls.sortBy,
      reversed: controls.sortReversed,
      getBook: (item) => item.book,
      getAddedAt: (item) => item.savedAt,
      isPinnedFirst: (item) => Boolean(item.isPinned),
      getPinnedAt: (item) => item.pinnedAt ?? null,
    });
  }, [allBookmarkedItems, controls, downloadedIds]);

  return (
    <div className="space-y-8 [overflow-wrap:anywhere]">
      <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
        Saved
      </h1>

      <div role="group" aria-label="Filter saved books" className="flex flex-wrap gap-2">
        {['All saved', 'Downloaded'].map((label, index) => {
          const selected = onlyDownloads === (index === 1);
          return (
            <button key={label} type="button" aria-pressed={selected}
              onClick={() => setOnlyDownloads(index === 1)}
              className={`min-h-12 rounded-xl border px-4 text-sm font-semibold ${selected
                ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'}`}>
              {selected && <CheckCircle2 aria-hidden="true" className="mr-1.5 inline size-4" />}
              {label}{index === 1 && ` (${downloads.length})`}
            </button>
          );
        })}
      </div>

      {!onlyDownloads && <>

      {ebooks.length > 0 && (
        <section className="space-y-2" aria-label="Ebooks">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">Ebooks</h2>
          {ebooks.map((item) => (
            <div key={item.book.id} className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] p-3">
              <span className="text-sm font-semibold">{item.book.title}</span>
              {item.status === 'ready'
                ? <button type="button" className="min-h-10 px-3 font-semibold text-[var(--accent)]" onClick={() => onRead?.(item)}>Read</button>
                : <span className="text-xs text-[var(--text-secondary)]">{ebookStatus(item)}</span>}
            </div>
          ))}
        </section>
      )}
      {grabItems.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            Imports &amp; Ready to Play
          </h2>
          <div className="space-y-2.5">
            {grabItems.map((item) => {
              const grab = item.unstartedGrab!;
              const inProgress = isGrabInProgress(grab);
              return (
                <SwipeToRemove
                  key={`grab-${item.id}`}
                  className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3.5 space-y-2.5"
                  onRemove={() => onDismissGrab(item, grab)}
                >
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={(event) => onSelectBook(item.book, event.currentTarget)}
                      className="flex items-center gap-3 min-w-0 flex-[1_1_11rem] text-left cursor-pointer"
                    >
                      <img
                        src={
                          item.book.coverUrl ??
                          item.book.defaultEdition.coverUrl ??
                          '/icon.svg'
                        }
                        alt=""
                        className="size-[56px] rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                          {item.book.title}
                        </p>
                        {item.book.authors.length > 0 && (
                          <p className="text-xs text-[var(--text-secondary)] truncate">
                            {item.book.authors.join(', ')}
                          </p>
                        )}
                        <div className="mt-1.5">
                          <GrabStatusPill grab={grab} />
                        </div>
                      </div>
                    </button>

                    {grab.status === 'ready' && grab.libraryItemId && (
                      <button
                        type="button"
                        onClick={() => onPlayLibraryItem(grab.libraryItemId!)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] text-[var(--accent-contrast)] px-3.5 py-2 text-xs font-bold shadow cursor-pointer shrink-0 hover:opacity-90"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        Play
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onDismissGrab(item, grab)}
                      aria-label={`Remove ${item.book.title} from Imports & Ready to Play`}
                      className="size-12 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-secondary)] hover:text-red-400 cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  {grab.status === 'failed' && grab.message && (
                    <p className="text-xs text-[var(--text-secondary)]">{grab.message}</p>
                  )}

                  {inProgress && <GrabProgressBar grab={grab} />}
                </SwipeToRemove>
              );
            })}
          </div>
        </section>
      )}

      {requestedItems.length > 0 && (
        <section className="space-y-3" aria-label="Recording requests">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">Recording requests</h2>
            {onClearRecordingRequests && <button type="button" disabled={clearing} aria-label="Clear recording requests"
              className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs font-semibold"
              onClick={async () => {
                setClearing(true);
                setClearError('');
                try {
                  await onClearRecordingRequests(requestedItems.flatMap(item => item.recordingRequest?.id ?? []));
                } catch {
                  setClearError('Could not clear recording requests. Please try again.');
                } finally {
                  setClearing(false);
                }
              }}>{clearing ? 'Clearing…' : 'Clear'}</button>}
          </div>
          {clearError && <p role="alert">{clearError}</p>}
          <ul className="space-y-2.5">
            {requestedItems.map(({ id, book, recordingRequest }) => (
              <li key={id} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                <p className="text-sm font-semibold">{book.title}</p>
                <p className="text-xs text-[var(--text-secondary)]">
                  {[...book.authors, recordingRequest?.performance].filter(Boolean).join(' · ')}
                </p>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  {recordingRequest && recordingRequestLabel(recordingRequest)}
                </p>
                {recordingRequest?.status === 'fulfilled' && book.libraryItemId && (
                  <button
                    type="button"
                    onClick={() => onPlayLibraryItem(book.libraryItemId!)}
                    aria-label={`Play ${book.title}`}
                    className="mt-2 inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-2 text-xs font-bold text-[var(--accent-contrast)]"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    Play
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="space-y-3" aria-label="Play Queue">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)] flex items-center gap-1.5">
            <ListMusic className="w-4 h-4" />
            Play Queue ({queue.length})
          </h2>
          <ClearQueue queue={queue} clear={onClearQueue} restore={onReorderQueue} />
        </div>
        {queue.length === 0 ? (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-5 text-center space-y-1.5">
            <ListMusic className="w-6 h-6 text-[var(--text-muted)] mx-auto" />
            <p className="text-sm font-medium text-[var(--text-primary)]">
              Play queue is empty
            </p>
            <p className="text-xs text-[var(--text-secondary)]">
              Add books with + Queue or start a series to line up what plays next.
            </p>
          </div>
        ) : (
          <PlayQueueList
            queue={queue}
            onSelectQueueItem={onSelectQueueItem}
            onReorderQueue={onReorderQueue}
            onRemoveFromQueue={onRemoveFromQueue}
            itemSurfaceClassName="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 flex items-center gap-2.5"
          />
        )}
      </section>

      <section className="space-y-3" aria-label="Bookmarked">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Bookmarked
        </h2>
        {allBookmarkedItems.length > 0 && (
          <LibraryControlsBar controls={controls} onChange={updateControls} />
        )}
        {allBookmarkedItems.length === 0 ? (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-6 text-center space-y-1.5">
            <Bookmark className="w-7 h-7 text-[var(--accent)] mx-auto" />
            <p className="text-sm font-semibold text-[var(--text-primary)]">
              No bookmarked books yet
            </p>
            <p className="text-xs text-[var(--text-secondary)]">
              Tap Save on any book sheet to add it to your want-to-listen list.
            </p>
          </div>
        ) : displayedBookmarkedItems.length === 0 ? (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-6 text-center space-y-2">
            <p className="text-sm font-medium text-[var(--text-primary)]">
              No saved books match this filter.
            </p>
            <button
              type="button"
              onClick={() => updateControls({ ...controls, statusFilter: 'all' })}
              className="rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--accent)] hover:opacity-80 cursor-pointer"
            >
              Show All
            </button>
          </div>
        ) : (
          <div
            data-testid="saved-books-container"
            data-layout={controls.layout}
            className={
              controls.layout === 'grid'
                ? 'grid grid-cols-[repeat(auto-fill,minmax(min(8rem,100%),1fr))] sm:grid-cols-3 md:grid-cols-4 gap-3'
                : 'space-y-2.5'
            }
          >
            {displayedBookmarkedItems.map((item) => {
              const coverSrc =
                item.book.coverUrl ??
                item.book.defaultEdition.coverUrl ??
                '/icon.svg';
              const authorLabel =
                item.book.authors.join(', ') || 'Unknown Author';
              const downloaded = isCatalogBookDownloaded(
                item.book,
                downloadedIds
              );
              const progressRatio = getCatalogBookProgressRatio(item.book);
              const durationSec =
                item.book.progress?.duration && item.book.progress.duration > 0
                  ? item.book.progress.duration
                  : (item.book.defaultEdition.minutes ?? 0) * 60;
              const remainingSec =
                durationSec > 0 && progressRatio > 0 && progressRatio < 1
                  ? Math.max(0, durationSec * (1 - progressRatio))
                  : 0;

              const pinButton = onTogglePin ? (
                <button
                  type="button"
                  onClick={() => onTogglePin(item)}
                  aria-label={
                    item.isPinned
                      ? `Unpin ${item.book.title}`
                      : `Pin ${item.book.title}`
                  }
                  aria-pressed={Boolean(item.isPinned)}
                  className={`size-[46px] rounded-xl border flex items-center justify-center hover:opacity-80 cursor-pointer shrink-0 ${
                    item.isPinned
                      ? 'bg-[var(--accent-soft)] border-[var(--accent)]/40 text-[var(--accent)]'
                      : 'bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-secondary)]'
                  }`}
                >
                  <Pin
                    className={`w-3.5 h-3.5 sm:w-4 sm:h-4 ${item.isPinned ? 'fill-current' : ''}`}
                  />
                </button>
              ) : null;

              const saveButton = (
                <button
                  type="button"
                  onClick={() => onToggleSave(item.book)}
                  aria-label={`Remove ${item.book.title} from Saved`}
                  className="size-[46px] rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--accent)] hover:opacity-80 cursor-pointer shrink-0"
                >
                  <Bookmark className="w-3.5 h-3.5 sm:w-4 sm:h-4 fill-current" />
                </button>
              );

              if (controls.layout === 'grid') {
                return (
                  <SwipeToRemove
                    key={`bm-${item.id}`} onRemove={() => onToggleSave(item.book)}
                    className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2.5 flex flex-col gap-2"
                  >
                    <button
                      type="button"
                      onClick={(event) => onSelectBook(item.book, event.currentTarget)}
                      className="min-w-0 text-left cursor-pointer group"
                    >
                      <div className="relative aspect-square rounded-xl overflow-hidden bg-[var(--bg-surface-elevated)]">
                        <img
                          src={coverSrc}
                          alt=""
                          className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                        />
                        {item.book.inLibrary && (
                          <span
                            aria-label="In Library"
                            className="absolute top-2 right-2 w-6 h-6 rounded-full bg-emerald-950/90 border border-emerald-500/50 text-emerald-400 flex items-center justify-center"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                          </span>
                        )}
                        {progressRatio > 0 && progressRatio < 1 && (
                          <div className="absolute bottom-0 inset-x-0 h-1 bg-zinc-800/90">
                            <div
                              className="h-full bg-[var(--accent)]"
                              style={{
                                width: `${Math.round(progressRatio * 100)}%`,
                              }}
                            />
                          </div>
                        )}
                      </div>
                      <p className="text-sm font-semibold text-[var(--text-primary)] mt-2 truncate">
                        {item.book.title}
                      </p>
                      <p className="text-xs text-[var(--text-secondary)] truncate">
                        {authorLabel}
                      </p>
                      <PersonalRating rating={getPersonalRating?.(item.book)} />
                    </button>
                    <CatalogAttribution editions={[item.book.defaultEdition, ...item.book.editions]} />
                    <div className="flex flex-wrap items-center justify-between gap-1.5 mt-auto pt-1">
                      <span className="text-[11px] text-[var(--text-muted)] truncate">
                        {item.book.progress?.isFinished
                          ? 'Finished'
                          : remainingSec > 0
                            ? `${formatDuration(remainingSec)} left`
                            : downloaded
                              ? 'Downloaded'
                              : durationSec > 0
                                ? formatDuration(durationSec)
                                : ''}
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        {pinButton}
                        {saveButton}
                      </div>
                    </div>
                  </SwipeToRemove>
                );
              }

              return (
                <SwipeToRemove
                  key={`bm-${item.id}`} onRemove={() => onToggleSave(item.book)}
                  className="flex flex-wrap items-center gap-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3"
                >
                  <button
                    type="button"
                    onClick={(event) => onSelectBook(item.book, event.currentTarget)}
                    className="flex items-center gap-3 min-w-0 flex-[1_1_12rem] text-left cursor-pointer"
                  >
                    <img
                      src={coverSrc}
                      alt=""
                      className="size-[56px] rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                          {item.book.title}
                        </p>
                        {item.book.inLibrary && (
                          <CheckCircle2
                            className="w-3.5 h-3.5 text-emerald-500 shrink-0"
                            aria-label="In Library"
                          />
                        )}
                      </div>
                      <p className="text-xs text-[var(--text-secondary)] truncate">
                        {authorLabel}
                      </p>
                      <PersonalRating rating={getPersonalRating?.(item.book)} />
                      {(progressRatio > 0 || durationSec > 0 || downloaded) && (
                        <div className="mt-1 space-y-1">
                          {progressRatio > 0 && progressRatio < 1 && (
                            <div className="h-1 w-full rounded-full bg-[var(--bg-surface-elevated)] overflow-hidden">
                              <div
                                className="h-full bg-[var(--accent)]"
                                style={{
                                  width: `${Math.round(progressRatio * 100)}%`,
                                }}
                              />
                            </div>
                          )}
                          <p className="text-[11px] text-[var(--text-muted)]">
                            {item.book.progress?.isFinished
                              ? 'Finished'
                              : remainingSec > 0
                                ? `${formatDuration(remainingSec)} left`
                                : durationSec > 0
                                  ? formatDuration(durationSec)
                                  : null}
                            {downloaded ? ' · Downloaded' : ''}
                          </p>
                        </div>
                      )}
                    </div>
                  </button>
                  <CatalogAttribution editions={[item.book.defaultEdition, ...item.book.editions]} />
                  <div className="ml-auto flex items-center gap-2">
                    {pinButton}
                    {saveButton}
                  </div>
                </SwipeToRemove>
              );
            })}
          </div>
        )}
      </section>

      </>}

      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)] flex items-center gap-1.5">
          <HardDriveDownload className="w-4 h-4" />
          Offline Downloads
        </h2>
        {downloads.length === 0 ? (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-dashed border-[var(--border-subtle)] p-5 text-center space-y-1.5">
            <Download className="w-6 h-6 text-[var(--text-muted)] mx-auto" />
            <p className="text-sm font-medium text-[var(--text-primary)]">
              No offline downloads
            </p>
            <p className="text-xs text-[var(--text-secondary)]">
              Downloaded audiobooks for offline listening will appear here.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {downloads.map(dl => {
              const check = checks.get(dl);
              const ready = check?.audio === 'ready' && (nativeListener || shellReady);
              const missing = check?.audio === 'missing';
              const unsupported = check?.audio === 'unsupported';
              const issue = missing || check?.missingText;
              const title = dl.book.title;
              const ebook = check?.readable;
              return (
                <div key={dl.libraryItemId} className="space-y-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3">
                  <button type="button" onClick={event => onSelectBook(dl.book, event.currentTarget)}
                    className="w-full flex items-start gap-3 min-w-0 text-left cursor-pointer">
                    <img src={dl.session.coverUrl ?? dl.book.coverUrl ?? dl.book.defaultEdition.coverUrl ?? '/icon.svg'}
                      alt="" className="size-[56px] rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0" />
                    <span className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                      <span className="block text-sm font-semibold text-[var(--text-primary)]">{title}</span>
                      <span className="block text-sm text-[var(--text-secondary)]">{dl.book.authors.join(', ') || dl.session.authorName}</span>
                    </span>
                  </button>
                  <div className="text-sm text-[var(--text-secondary)] space-y-1">
                    <p className={ready ? 'font-medium text-[var(--text-primary)]' : undefined}>
                      {ready ? 'Offline ready' : missing ? 'Incomplete audio' : 'Downloaded'} · {formatBytes(dl.totalBytes)}
                      {ebook && ' · Ebook saved'}
                    </p>
                    {!check && <p>Checking files…</p>}
                    {check?.audio === 'ready' && !ready && <p>Audio available here. Reopen online once to enable offline launch.</p>}
                    {check?.audio === 'unverified' && <p>Playback unverified. Test this copy before going offline.</p>}
                    {unsupported && <p>This browser needs the server to play this format. Try streaming or use the app.</p>}
                    {check?.missingText && <p>A saved ebook is unavailable.</p>}
                    {issue && <p>Remove this copy, then download it again from the book details.</p>}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" disabled={(missing || unsupported) && !isOnline}
                      onClick={() => {
                        if (onPlayDownload && !missing && !unsupported) onPlayDownload(dl.libraryItemId);
                        else onPlayLibraryItem(dl.libraryItemId, !missing && !unsupported);
                      }}
                      aria-label={missing || unsupported ? `Stream ${title}` : `Play ${title}${ready ? ' offline' : ''}`}
                      className="inline-flex min-h-12 items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] text-[var(--accent-contrast)] px-4 text-sm font-bold cursor-pointer disabled:opacity-60">
                      <Play aria-hidden="true" className="size-4 fill-current" />
                      {missing || unsupported ? 'Stream' : 'Play'}
                    </button>
                    {ebook ? (
                      <button type="button" className="min-h-12 rounded-xl border border-[var(--border-subtle)] px-3 text-sm font-semibold"
                        onClick={() => onRead?.(ebook)}>Read</button>
                    ) : onDownloadEbook && !issue && check && (
                      <button type="button" className="min-h-12 rounded-xl border border-[var(--border-subtle)] px-3 text-sm font-semibold"
                        onClick={() => onDownloadEbook(dl)}>Add ebook</button>
                    )}
                    {onRemoveDownload && (
                      <button type="button" onClick={() => onRemoveDownload(dl.libraryItemId)}
                        aria-label={`Remove offline download ${title}`}
                        className="ml-auto inline-flex min-h-12 min-w-12 items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] px-2 text-sm text-[var(--text-secondary)] cursor-pointer">
                        <Trash2 aria-hidden="true" className="size-4" />
                        {issue && 'Remove'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
