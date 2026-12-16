import { ebookStatus } from '../ebookStatus';
import type { EbookImport } from '@audiostream/shared';
import { CatalogAttribution } from './CatalogAttribution';
import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  CheckCircle2,
  Clock,
  Download,
  HardDriveDownload,
  ListMusic,
  Loader2,
  Play,
  Trash2,
} from 'lucide-react';
import type {
  CatalogBook,
  GrabJob,
  OfflineDownloadRecord,
  PlayQueueItem,
  SavedBook,
} from '@audiostream/shared';
import { formatBytes } from '../offline/downloadManager';
import { PlayQueueList } from './PlayQueueList';
import { SwipeToRemove } from './SwipeToRemove';

interface SavedViewProps {
  items: SavedBook[];
  ebooks?: EbookImport[];
  onDownloadEbook?: (download: OfflineDownloadRecord) => void;
  onRead?: (item: EbookImport) => void;
  queue?: PlayQueueItem[];
  downloads?: OfflineDownloadRecord[];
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

function GrabStatusPill({ grab }: { grab: GrabJob }) {
  if (grab.status === 'ready') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-500">
        <CheckCircle2 className="w-3 h-3" />
        Ready
      </span>
    );
  }
  if (grab.queuedForDownload) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--text-secondary)]">
        <Clock className="h-3 w-3" />
        Queued for download
      </span>
    );
  }
  if (grab.status === 'failed') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-red-500/15 border border-red-500/30 px-2.5 py-0.5 text-[11px] font-semibold text-red-400">
        <AlertCircle className="w-3 h-3" />
        Failed
      </span>
    );
  }
  const label =
    grab.status === 'processing'
      ? 'Importing…'
      : grab.status === 'downloading'
        ? grab.progress > 0
          ? `Downloading ${grab.progress}%`
          : 'Downloading…'
        : 'Searching…';

  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-soft)] border border-[var(--accent)]/30 px-2.5 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
      <Loader2 className="w-3 h-3 animate-spin" />
      {label}
    </span>
  );
}

/**
 * Saved tab combining unstarted GrabJob items (with live SSE progress & Ready state),
 * bookmarked CatalogBooks, and an Offline Downloads placeholder.
 */
export function SavedView({
  items,
  ebooks = [],
  onRead,
  onDownloadEbook,
  queue = [],
  downloads = [],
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
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState('');
  const [shellReady, setShellReady] = useState(false);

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
  const bookmarkedItems = items.filter((item) => item.isBookmarked && (!item.recordingRequest || item.recordingRequest.hidden || item.unstartedGrab));

  return (
    <div className="space-y-8">
      <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
        Saved
      </h1>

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
              const inProgress =
                grab.status === 'searching' ||
                grab.status === 'downloading' ||
                grab.status === 'processing';
              return (
                <SwipeToRemove
                  key={`grab-${item.id}`}
                  className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3.5 space-y-2.5"
                  onRemove={() => onDismissGrab(item, grab)}
                >
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={(event) => onSelectBook(item.book, event.currentTarget)}
                      className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <img
                        src={
                          item.book.coverUrl ??
                          item.book.defaultEdition.coverUrl ??
                          '/icon.svg'
                        }
                        alt={item.book.title}
                        className="w-14 h-14 rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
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
                      className="w-9 h-9 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-secondary)] hover:text-red-400 cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  {grab.status === 'failed' && grab.message && (
                    <p className="text-xs text-[var(--text-secondary)]">{grab.message}</p>
                  )}

                  {inProgress && (
                    <div className="h-1.5 w-full rounded-full bg-[var(--bg-surface-elevated)] overflow-hidden">
                      <div
                        className="h-full bg-[var(--accent)] transition-all duration-300"
                        style={{
                          width: `${
                            grab.status === 'searching'
                              ? 12
                              : grab.status === 'processing'
                                ? 95
                                : Math.max(15, grab.progress)
                          }%`,
                        }}
                      />
                    </div>
                  )}
                </SwipeToRemove>
              );
            })}
          </div>
        </section>
      )}

      {requestedItems.length > 0 && (
        <section className="space-y-3" aria-label="Recording requests">
          <div className="flex items-center justify-between">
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
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)] flex items-center gap-1.5">
            <ListMusic className="w-4 h-4" />
            Play Queue ({queue.length})
          </h2>
          {queue.length > 0 && onClearQueue && (
            <button
              type="button"
              onClick={onClearQueue}
              aria-label="Clear queue"
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-semibold text-[var(--text-secondary)] hover:text-red-400 cursor-pointer"
            >
              Clear
            </button>
          )}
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

      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Bookmarked
        </h2>
        {bookmarkedItems.length === 0 ? (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-6 text-center space-y-1.5">
            <Bookmark className="w-7 h-7 text-[var(--accent)] mx-auto" />
            <p className="text-sm font-semibold text-[var(--text-primary)]">
              No bookmarked books yet
            </p>
            <p className="text-xs text-[var(--text-secondary)]">
              Tap Save on any book sheet to add it to your want-to-listen list.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {bookmarkedItems.map((item) => (
              <SwipeToRemove
                key={`bm-${item.id}`}
                className="flex items-center gap-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3"
                onRemove={() => onToggleSave(item.book)}
              >
                <button
                  type="button"
                  onClick={(event) => onSelectBook(item.book, event.currentTarget)}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                >
                  <img
                    src={
                      item.book.coverUrl ??
                      item.book.defaultEdition.coverUrl ??
                      '/icon.svg'
                    }
                    alt={item.book.title}
                    className="w-14 h-14 rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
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
                      {item.book.authors.join(', ') || 'Unknown Author'}
                    </p>
                  </div>
                </button>
                <CatalogAttribution editions={[item.book.defaultEdition, ...item.book.editions]} />
                <button
                  type="button"
                  onClick={() => onToggleSave(item.book)}
                  aria-label={`Remove ${item.book.title} from Saved`}
                  className="w-9 h-9 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--accent)] hover:opacity-80 cursor-pointer shrink-0"
                >
                  <Bookmark className="w-4 h-4 fill-current" />
                </button>
              </SwipeToRemove>
            ))}
          </div>
        )}
      </section>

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
            {downloads.map((dl) => (
              <div
                key={`dl-${dl.libraryItemId}`}
                className="flex items-center gap-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3"
              >
                <button
                  type="button"
                  onClick={(event) => onSelectBook(dl.book, event.currentTarget)}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                >
                  <img
                    src={
                      dl.session.coverUrl ??
                      dl.book.coverUrl ??
                      dl.book.defaultEdition.coverUrl ??
                      '/icon.svg'
                    }
                    alt={dl.book.title}
                    className="w-14 h-14 rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                      {dl.book.title}
                    </p>
                    <p className="text-xs text-[var(--text-secondary)] truncate">
                      {dl.book.authors.join(', ') || dl.session.authorName}
                    </p>
                    <p className={`text-[11px] font-medium mt-0.5 ${shellReady ? 'text-emerald-500' : 'text-[var(--text-secondary)]'}`}>
                      {shellReady ? 'Offline ready' : 'Downloaded'} · {formatBytes(dl.totalBytes)}
                    </p>
                  </div>
                </button>
                {dl.ebooks?.length ? (
                  <button type="button" className="text-xs font-semibold text-[var(--accent)]"
                    onClick={() => onRead?.(dl.ebooks![0].item)}>Read</button>
                ) : onDownloadEbook && (
                  <button type="button" className="text-xs font-semibold text-[var(--accent)]"
                    onClick={() => onDownloadEbook(dl)}>Add ebook</button>
                )}
                <button
                  type="button"
                  onClick={() => onPlayLibraryItem(dl.libraryItemId, true)}
                  aria-label={`Play ${dl.book.title}${shellReady ? ' offline' : ''}`}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] text-[var(--accent-contrast)] px-3 py-2 text-xs font-bold shadow cursor-pointer shrink-0 hover:opacity-90"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  Play
                </button>
                {onRemoveDownload && (
                  <button
                    type="button"
                    onClick={() => onRemoveDownload(dl.libraryItemId)}
                    aria-label={`Remove offline download ${dl.book.title}`}
                    className="w-9 h-9 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-secondary)] hover:text-red-400 cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
