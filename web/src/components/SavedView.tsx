import { Cover } from './Cover';
import { PageTitle } from './Brand';
import { ClearQueue } from './ConfirmDialog';
import { ebookStatus } from '../ebookStatus';
import { useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  CheckCircle2,
  Download,
  HardDriveDownload,
  ListMusic,
  Loader2,
  Play,
  Trash2,
} from 'lucide-react';
import type {
  CatalogBook,
  EbookImport,
  GrabJob,
  OfflineDownloadRecord,
  PlayQueueItem,
  SavedBook,
} from '@audiostream/shared';
import { deviceStatus, useDownloads, type Downloads } from '../offline/useDownloads';
import { formatBytes } from '../offline/downloadManager';
import { PlayQueueList } from './PlayQueueList';
import { SwipeToRemove } from './SwipeToRemove';

export type SavedSection = 'For later' | 'Downloads' | 'Queue' | 'Requests';

interface SavedViewProps {
  selected?: SavedSection;
  select?: (section: SavedSection) => void;
  unavailable?: (section: 'saved' | 'queue' | 'ebooks') => boolean;
  files?: Downloads;
  onRepair?: (record: OfflineDownloadRecord) => void;
  items: SavedBook[];
  ebooks?: EbookImport[];
  onDownloadEbook?: (download: OfflineDownloadRecord) => void;
  onRead?: (item: EbookImport) => void;
  queue?: PlayQueueItem[];
  downloads?: OfflineDownloadRecord[];
  isOnline?: boolean;
  onSelectBook: (book: CatalogBook) => void;
  onPlayLibraryItem: (itemId: string, preferDownload?: boolean) => void;
  onToggleSave: (book: CatalogBook) => void;
  onDismissGrab: (item: SavedBook, job: GrabJob) => void;
  onSelectQueueItem?: (item: PlayQueueItem) => void;
  onReorderQueue?: (nextQueue: PlayQueueItem[]) => void;
  onRemoveFromQueue?: (bookId: string) => void;
  onClearQueue?: () => void;
  onRemoveDownload?: (libraryItemId: string) => void;
}

function GrabStatusPill({ grab }: { grab: GrabJob }) {
  if (grab.status === 'ready') {
    return (
      <span className="status-pill status-ready">
        <CheckCircle2 className="w-3 h-3" />
        Ready
      </span>
    );
  }
  if (grab.status === 'failed') {
    return (
      <span className="status-pill status-error">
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
    <span className="status-pill status-pending">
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
  items, files, onRepair, selected, select, unavailable,
  ebooks = [],
  onRead,
  onDownloadEbook,
  queue = [],
  downloads = [],
  isOnline = true,
  onSelectBook,
  onPlayLibraryItem,
  onToggleSave,
  onDismissGrab,
  onSelectQueueItem,
  onReorderQueue,
  onRemoveFromQueue,
  onClearQueue,
  onRemoveDownload,
}: SavedViewProps) {
  const [section, setSection] = useState<SavedSection>('For later');
  const view = selected ?? section;
  const choose = select ?? setSection;
  const localChecks = useDownloads(files ? undefined : downloads, String(isOnline));
  const { checks } = files ?? localChecks;

  const grabItems = items.filter((item) => item.unstartedGrab !== null);
  const bookmarkedItems = items.filter((item) => item.isBookmarked);
  const ebooksByBook = new Map(ebooks.map((item) => [item.book.id, item]));
  const ebookOnly = ebooks.filter((item) => !grabItems.some((saved) => saved.id === item.book.id));

  function readAction(item: EbookImport | undefined) {
    if (!item) return null;
    return item.status === 'ready' ? (
      <button type="button" onClick={() => onRead?.(item)}
        className="min-h-9 rounded-xl border border-[var(--border-subtle)] px-3 text-xs font-semibold">
        Read
      </button>
    ) : <span className="text-xs text-[var(--text-secondary)]">{ebookStatus(item)}</span>;
  }

  return (
    <div className="space-y-6">
      <PageTitle>Saved</PageTitle>

      <div role="group" aria-label="Saved collections" className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {(['For later','Downloads','Queue','Requests'] as const).map((label, index) => {
          const count = [bookmarkedItems.length, downloads.length, queue.length, grabItems.length + ebookOnly.length][index];
          const incomplete = index === 2 ? unavailable?.('queue') : index === 1 ? false
            : unavailable?.('saved') || (index === 3 && unavailable?.('ebooks'));
          return <button key={label} type="button" aria-pressed={label === view} onClick={() => choose(label)}
            className={'min-h-12 rounded-xl border px-2 py-2 text-sm font-semibold ' + (label === view
              ? 'border-[var(--accent)] bg-[var(--accent-soft)]' : 'border-[var(--border-subtle)] text-[var(--text-secondary)]')}>
            {label}{!incomplete && ' (' + count + ')'}
          </button>;
        })}
      </div>
      {view === 'For later' && grabItems.some(item => item.unstartedGrab?.status === 'failed') &&
        <button type="button" className="min-h-11 text-sm text-[var(--danger)]" onClick={() => choose('Requests')}>A request failed · Review requests</button>}
      {view === 'Requests' && <>
      {!grabItems.length && !ebookOnly.length && !unavailable?.('saved') && !unavailable?.('ebooks') &&
        <p className="text-sm">No requests yet. Requests for recordings and ebooks appear here.</p>}
      {(grabItems.length > 0 || ebookOnly.length > 0) && (
        <section className="space-y-3">
          <h2 className="section-title">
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
                      onClick={() => onSelectBook(item.book)}
                      className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <Cover
                        src={
                          item.book.coverUrl ??
                          item.book.defaultEdition.coverUrl
                        }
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
                        className="inline-flex items-center gap-1.5 rounded-xl brand-action px-3.5 py-2 text-xs font-bold shadow cursor-pointer shrink-0 hover:opacity-90"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        Play
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onDismissGrab(item, grab)}
                      aria-label={`Remove ${item.book.title} from Imports & Ready to Play`}
                      className="size-12 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--danger)] cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  {ebooksByBook.has(item.id) && (
                    <div className="flex justify-end">{readAction(ebooksByBook.get(item.id))}</div>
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
            {ebookOnly.map((item) => (
              <div key={item.book.id} className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                <button type="button" onClick={() => onSelectBook(item.book)} className="min-w-0 truncate text-left text-sm font-semibold">
                  {item.book.title}
                </button>
                {readAction(item)}
              </div>
            ))}
          </div>
        </section>
      )}

      </>}
      {view === 'Queue' && <section className="space-y-3" aria-label="Play Queue">
        <div className="flex items-center justify-between">
          <h2 className="section-title flex items-center gap-1.5">
            <ListMusic className="w-4 h-4" />
            Play Queue{!unavailable?.('queue') && ' (' + queue.length + ')'}
          </h2>
          <ClearQueue queue={queue} clear={onClearQueue} restore={onReorderQueue} />
        </div>
        {queue.length === 0 ? unavailable?.('queue') ? null : (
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
      </section>}

      {view === 'For later' && <section className="space-y-3">
        <h2 className="section-title">
          Saved books
        </h2>
        {bookmarkedItems.length === 0 ? unavailable?.('saved') ? null : (
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-6 text-center space-y-1.5">
            <Bookmark className="w-7 h-7 text-[var(--accent)] mx-auto" />
            <p className="text-sm font-semibold text-[var(--text-primary)]">
              No books saved for later
            </p>
            <p className="text-xs text-[var(--text-secondary)]">
              Choose Save for later in book details to keep a title here.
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
                  onClick={() => onSelectBook(item.book)}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                >
                  <Cover
                    src={
                      item.book.coverUrl ??
                      item.book.defaultEdition.coverUrl
                    }
                    className="w-14 h-14 rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                        {item.book.title}
                      </p>
                      {item.book.inLibrary && (
                        <CheckCircle2
                          className="w-3.5 h-3.5 text-[var(--success)] shrink-0"
                          aria-label="In Library"
                        />
                      )}
                    </div>
                    <p className="text-xs text-[var(--text-secondary)] truncate">
                      {item.book.authors.join(', ') || 'Unknown Author'}
                    </p>
                    {item.queueOnReleaseAt && (
                      <p className="text-xs text-[var(--text-secondary)]">
                        Joins your queue on {new Date(item.queueOnReleaseAt).toLocaleDateString(undefined, { dateStyle: 'long' })}
                      </p>
                    )}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => onToggleSave(item.book)}
                  aria-label={`Remove ${item.book.title} from Saved`}
                  className="size-12 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--accent)] hover:opacity-80 cursor-pointer shrink-0"
                >
                  <Bookmark className="w-4 h-4 fill-current" />
                </button>
              </SwipeToRemove>
            ))}
          </div>
        )}
      </section>}

      {view === 'Downloads' && <section className="space-y-3">
        <h2 className="section-title flex items-center gap-1.5">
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
              While online, open a book and choose Download to device. Look for “Available offline” before disconnecting.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {downloads.map(dl => {
              const check = checks.get(dl);
              const status = deviceStatus(files ?? localChecks, dl);
              const ready = status === 'Available offline';
              const recording = dl.book.editions.find(edition => edition.libraryItemId === dl.libraryItemId)
                ?? { ...dl.book.defaultEdition, libraryItemId: dl.libraryItemId };
              const missing = check?.audio === 'missing';
              const unsupported = check?.audio === 'unsupported';
              const issue = missing || check?.missingText;
              const title = dl.book.title;
              const ebook = check?.readable;
              return (
                <div key={dl.libraryItemId} className="space-y-3 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3">
                  <button type="button" onClick={() => onSelectBook({ ...dl.book, defaultEdition: recording })}
                    className="w-full flex items-start gap-3 min-w-0 text-left cursor-pointer">
                    <Cover src={dl.session.coverUrl ?? dl.book.coverUrl ?? dl.book.defaultEdition.coverUrl}
                      className="size-14 rounded-xl object-cover bg-[var(--bg-surface-elevated)] shrink-0" />
                    <span className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                      <span className="block text-sm font-semibold text-[var(--text-primary)]">{title}</span>
                      {dl.book.editions.length > 1 && <span className="block text-xs">{recording.isGraphicAudio ? 'Dramatized · ' : ''}{recording.narrators.join(', ')}</span>}
                      <span className="block text-sm text-[var(--text-secondary)]">{dl.book.authors.join(', ') || dl.session.authorName}</span>
                    </span>
                  </button>
                  <div className="text-sm text-[var(--text-secondary)] space-y-1">
                    <p className={ready ? 'font-medium text-[var(--text-primary)]' : undefined}>
                      {status} · {formatBytes(dl.totalBytes)}
                      {ebook && ' · Ebook saved'}
                    </p>
                    {check?.audio === 'ready' && !ready && <p>Audio available here. Reopen online once to enable offline launch.</p>}
                    {check?.audio === 'unverified' && <p>Test this copy before going offline.</p>}
                    {unsupported && <p>This browser needs the server to play this format. Try streaming or use the app.</p>}
                    {check?.missingText && <p>A saved ebook is unavailable.</p>}
                    {issue && <p>{!isOnline && 'Reconnect to repair this download. '}Repair keeps your other files on this device.</p>}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" disabled={!check || ((missing || unsupported) && !isOnline)}
                      onClick={() => onPlayLibraryItem(dl.libraryItemId, !missing && !unsupported)}
                      aria-label={missing || unsupported ? `Stream ${title}` : `Play ${title}${ready ? ' offline' : ''}`}
                      className="inline-flex min-h-12 items-center justify-center gap-1.5 rounded-xl brand-action px-4 text-sm font-bold cursor-pointer disabled:opacity-60">
                      <Play aria-hidden="true" className="size-4 fill-current" />
                      {missing || unsupported ? 'Stream' : 'Play'}
                    </button>
                    {issue && onRepair && <button type="button" disabled={!isOnline}
                      className="player-sheet-button text-sm" onClick={() => onRepair(dl)}>Repair download</button>}
                    {ebook ? (
                      <button type="button" className="min-h-12 rounded-xl border border-[var(--border-subtle)] px-3 text-sm font-semibold"
                        onClick={() => onRead?.(ebook)}>Read</button>
                    ) : onDownloadEbook && !issue && check && (
                      <button type="button" className="min-h-12 rounded-xl border border-[var(--border-subtle)] px-3 text-sm font-semibold"
                        onClick={() => onDownloadEbook(dl)}>Add ebook</button>
                    )}
                    {onRemoveDownload && (
                      <button type="button" onClick={() => onRemoveDownload(dl.libraryItemId)}
                        aria-label={`Remove download for ${title}`}
                        className="ml-auto inline-flex min-h-12 min-w-12 items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] px-2 text-sm text-[var(--text-secondary)] cursor-pointer">
                        <Trash2 aria-hidden="true" className="size-4" />
                        Remove download
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>}
    </div>
  );
}
