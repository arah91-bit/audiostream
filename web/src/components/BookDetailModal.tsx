import { listenedPercent, remainingTime } from '../playbackDisplay';
import { chapterAt } from './PlaybackTimeline';
import type { PlaybackSession } from '@audiostream/shared';
import { Cover } from './Cover';
import { ConfirmDialog } from './ConfirmDialog';
import { ebookStatus } from '../ebookStatus';
import { upcomingRelease } from '../upcomingRelease';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  BookOpen,
  Check,
  CheckCircle2,
  Download,
  ListPlus,
  Loader2,
  Play,
  RotateCcw,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import {
  getEditionLibraryItemId,
  splitGenreSegments,
  type CatalogBook,
  type Edition,
  type EbookImport,
  type GrabJob,
} from '@audiostream/shared';
import { api, formatDuration } from '../api';

function formatReleaseDate(value: string): string {
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (isoMatch) {
    const [, year, month, day] = isoMatch;
    return `${Number(month)}/${Number(day)}/${year}`;
  }
  const parsed = new Date(value);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString('en-US');
  }
  return value;
}

interface Props {
  book: CatalogBook;
  listenerId?: string;
  initialEdition?: Edition;
  activeGrab: GrabJob | null;
  onClose: () => void;
  onPlayLibraryItem: (itemId: string) => void | Promise<boolean>;
  onReadAlong?: () => Promise<void>;
  onSelectEdition?: (edition: Edition) => void;
  actionError?: string;
  position?: number;
  duration?: number;
  speed?: number;
  chapters?: PlaybackSession['chapters'];
  offline?: boolean;
  offlineStatus?: string;
  deviceBytes?: string;
  repairText?: boolean;
  downloadBusy?: boolean;
  onCancelDownload?: (id: string) => void;
  onGrabEdition: (title: string, edition: Edition) => void;
  requestsAvailable?: boolean;
  onImportAndRead?: (title: string, edition: Edition) => void;
  ebook?: EbookImport;
  openReaderWhenReady?: boolean;
  onSelectAuthor?: (authorName: string) => void;
  onSelectSeries?: (seriesTitle: string) => void;
  onSelectNarrator?: (narratorName: string) => void;
  onSelectGenre?: (genreName: string) => void;
  onSelectPublisher?: (publisherName: string) => void;
  onAddToQueue?: (book: CatalogBook, edition: Edition) => void;
  scheduledForRelease?: boolean;
  isInQueue?: boolean;
  onToggleSave?: (book: CatalogBook) => void;
  isSaved?: boolean;
  onDownload?: (itemId: string) => void;
  onRemoveDownload?: (itemId: string) => void;
  isDownloaded?: boolean;
  downloading?: boolean;
  downloadProgress?: number;
  onProgressUpdated?: (
    itemId: string,
    update: { isFinished: boolean }
  ) => void;
}

export function BookDetailModal({
  book,
  listenerId,
  initialEdition, onReadAlong, onSelectEdition, actionError, position = 0, duration, speed = 1, chapters,
  offlineStatus, offline, deviceBytes, repairText, downloadBusy, onCancelDownload,
  activeGrab,
  onClose,
  onPlayLibraryItem,
  onGrabEdition,
  requestsAvailable = true,
  onImportAndRead,
  ebook,
  openReaderWhenReady,
  onSelectAuthor,
  onSelectSeries,
  onSelectNarrator,
  onSelectGenre,
  onSelectPublisher,
  onAddToQueue,
  scheduledForRelease = false,
  isInQueue = false,
  onToggleSave,
  isSaved = false,
  onDownload,
  onRemoveDownload,
  isDownloaded = false,
  downloading = false,
  downloadProgress = 0,
  onProgressUpdated,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const launcher = document.activeElement;
    if (!dialog.open) dialog.showModal();
    closeRef.current?.focus();

    return () => {
      dialog.close?.();
      if (launcher instanceof HTMLElement && launcher.isConnected) launcher.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (!dialog?.open || event.defaultPrevented || document.querySelector('dialog[data-confirmation][open]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;

      const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
        'a[href], button, input, select, textarea, summary, [tabindex]',
      )).filter((control) =>
        control.tabIndex >= 0 &&
        !control.matches(':disabled') &&
        !control.closest('[hidden], [inert]') &&
        (control.checkVisibility?.({ visibilityProperty: true }) ?? true)
      );
      if (controls.length === 0) return;

      const current = controls.findIndex((control) => control === document.activeElement);
      const next = event.shiftKey
        ? current <= 0 ? controls.length - 1 : current - 1
        : (current + 1) % controls.length;

      event.preventDefault();
      controls[next]?.focus();
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const bookEditions = book.editions.length > 0 ? book.editions : [book.defaultEdition];
  const initialEditionIndex = initialEdition
    ? bookEditions.findIndex((edition) => edition.primaryAsin === initialEdition.primaryAsin)
    : 0;
  const editions = initialEdition && initialEditionIndex === -1
    ? [initialEdition, ...bookEditions]
    : bookEditions;
  const [selectedIdx, setSelectedIdx] = useState(Math.max(0, initialEditionIndex));
  const [resetting, setResetting] = useState(false);
  const [progressBusy, setProgressBusy] = useState<'finish' | 'reset' | null>(
    null
  );
  const [progressNotice, setProgressNotice] = useState<string | null>(null);
  const [progressError, setProgressError] = useState<string | null>(null);

  const selected = editions[selectedIdx] ?? book.defaultEdition;

  const resolvedItemId = getEditionLibraryItemId(book, selected);

  const release = !resolvedItemId && upcomingRelease(selected);

  const isGrabbingThis =
    !resolvedItemId &&
    activeGrab !== null &&
    activeGrab.asins[0] === selected.primaryAsin &&
    activeGrab.status !== 'failed' &&
    activeGrab.status !== 'ready';

  const isFailedThis =
    !resolvedItemId &&
    activeGrab !== null &&
    activeGrab.asins[0] === selected.primaryAsin &&
    activeGrab.status === 'failed';

  const [pending, setPending] = useState<'audio' | 'ebook'>();
  const [failure, setFailure] = useState('');
  const [more, setMore] = useState(false);
  const [updated, setUpdated] = useState(false);
  const total = duration ?? (selected.minutes ?? 0) * 60;
  const started = !updated && position > 0 && position < total;
  const broken = offlineStatus === 'Incomplete audio';
  const blocked = offline && (!isDownloaded || broken || offlineStatus === 'Streaming required');
  const pairedRequest = !resolvedItemId && !ebook && onImportAndRead && requestsAvailable && !release;
  async function runAction(kind: 'audio' | 'ebook') {
    if (pending) return;
    setPending(kind);
    setFailure('');
    try {
      if (kind === 'ebook') await onImportAndRead?.(book.title, selected);
      else if (resolvedItemId) {
        if (await onPlayLibraryItem(resolvedItemId) === false) throw new Error();
      } else await onGrabEdition(book.title, selected);
    } catch {
      setFailure('Could not start “' + book.title + '”. Try again.');
    } finally {
      setPending(undefined);
    }
  }
  function handlePlayClick() { void runAction('audio'); }

  async function handleProgressAction(action: 'finish' | 'reset') {
    if (!resolvedItemId || progressBusy) return;
    setProgressBusy(action);
    setProgressNotice(null);
    setProgressError(null);
    try {
      if (action === 'finish') {
        await api.markFinished(resolvedItemId, Date.now(), listenerId);
        setUpdated(true);
        setProgressNotice('Marked as finished');
        onProgressUpdated?.(resolvedItemId, { isFinished: true });
      } else {
        await api.resetProgress(resolvedItemId, Date.now(), listenerId);
        setUpdated(true);
        setProgressNotice('Progress reset');
        onProgressUpdated?.(resolvedItemId, { isFinished: false });
      }
    } catch (err) {
      setProgressError(
        err instanceof Error ? err.message : 'Failed to update progress'
      );
    } finally {
      setProgressBusy(null);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      data-book-detail
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-hidden bg-transparent text-[var(--text-primary)] outline-none open:flex items-end sm:items-center justify-center p-0 sm:p-4 backdrop:bg-black/70 backdrop:backdrop-blur-sm"
    >
      {resetting && <ConfirmDialog title="Reset progress?"
        description={`Return “${book.title}” to the beginning on your synced devices?`}
        action="Reset to start" onCancel={() => setResetting(false)}
        onConfirm={() => { setResetting(false); void handleProgressAction('reset'); }} />}
      <div className="w-full max-w-lg max-h-[92dvh] overflow-y-auto overscroll-contain rounded-t-3xl sm:rounded-3xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-2xl pb-[calc(1rem+env(safe-area-inset-bottom))]">
        <div className="sticky top-0 z-10 flex items-center justify-between px-4 pt-3 pb-2 bg-[var(--bg-surface)]/95 backdrop-blur">
          <div className="w-9" aria-hidden="true" />
          <div
            className="w-10 h-1 rounded-full bg-[var(--border-subtle)] sm:hidden"
            aria-hidden="true"
          />
          <button
            type="button"
            ref={closeRef}
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-[var(--bg-surface-elevated)] hover:opacity-80 flex items-center justify-center text-[var(--text-secondary)] cursor-pointer"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-5 sm:px-6 pb-6">
          <div className="flex gap-4 items-start">
            <Cover
              src={selected.coverUrl ?? book.coverUrl}
              className="w-28 h-28 sm:w-32 sm:h-32 rounded-2xl object-cover shadow-lg bg-[var(--bg-surface-elevated)] shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap gap-1.5 mb-2">
                {resolvedItemId ? (
                  <span className="status-pill status-ready">
                    <CheckCircle2 className="w-3 h-3" /> In Library
                  </span>
                ) : (
                  <span className="status-pill status-pending">
                    <Sparkles className="w-3 h-3" /> On Demand
                  </span>
                )}
                {selected.isGraphicAudio && (
                  <span className="status-pill status-pending">
                    GraphicAudio
                    {selected.partCount > 1
                      ? ` · ${selected.partCount} Parts`
                      : ''}
                  </span>
                )}
              </div>

              <h2 id={titleId} className="listening-title text-[1.4rem] leading-tight">
                {book.title}
              </h2>
              {book.subtitle && (
                <p className="text-xs text-[var(--text-muted)] mt-0.5">
                  {book.subtitle}
                </p>
              )}

              <div className="contributors flex flex-wrap items-center gap-x-1.5 gap-y-1 mt-1">
                {book.authors.length > 0 ? (
                  book.authors.map((author) => (
                    <button
                      key={author}
                      type="button"
                      onClick={() => onSelectAuthor?.(author)}
                      className="text-sm font-medium text-[var(--accent)] hover:underline text-left cursor-pointer"
                    >
                      {author}
                    </button>
                  ))
                ) : (
                  <span className="text-sm text-[var(--text-secondary)]">
                    Unknown Author
                  </span>
                )}
              </div>

              {book.series.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mt-1.5">
                  {book.series.map((s) => (
                    <button
                      key={`${s.title}-${s.seq ?? ''}`}
                      type="button"
                      onClick={() => onSelectSeries?.(s.title)}
                      className="inline-flex items-center rounded-lg bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--accent)] hover:border-[var(--accent)]/40 transition cursor-pointer"
                    >
                      {s.title}
                      {s.seq ? ` #${s.seq}` : ''}
                    </button>
                  ))}
                </div>
              )}

              {selected.narrators.length > 0 && (
                <div className="contributors flex flex-wrap items-center gap-x-1.5 text-xs text-[var(--text-secondary)]">
                  {selected.narrators.map((name, index) => (
                    <button type="button" key={name} className="text-left hover:underline"
                      onClick={() => onSelectNarrator?.(name)}>
                      {index === 0 ? `Narrated by ${name}` : name}
                    </button>
                  ))}
                </div>
              )}
              {editions.length === 1 && selected.minutes && (
                <p className="text-xs text-[var(--text-muted)] mt-0.5">
                  <span>{selected.isGraphicAudio ? 'Dramatized' : selected.isUnabridged ? 'Unabridged' : 'Abridged'} · </span><span>{formatDuration(selected.minutes * 60)}</span>
                </p>
              )}
            </div>
          </div>

          {editions.length > 1 && (
            <fieldset className="mt-4 min-w-0 space-y-2" disabled={!!pending || !!progressBusy}>
              <legend className="text-sm font-semibold">Choose recording</legend>
              {editions.map((ed, idx) => (
                <label key={ed.primaryAsin} className={'flex items-center gap-3 rounded-xl border p-3 cursor-pointer ' + (idx === selectedIdx
                  ? 'bg-[var(--accent-soft)] border-[var(--accent)]' : 'border-[var(--border-subtle)]')}>
                  <input type="radio" className="size-5 shrink-0" name={titleId + '-recording'}
                    checked={idx === selectedIdx} onChange={() => {
                      setSelectedIdx(idx);
                      setProgressNotice(null); setProgressError(null); setUpdated(false); setFailure('');
                      onSelectEdition?.(ed);
                    }} />
                  <span className="text-sm font-semibold">
                    {ed.isGraphicAudio ? 'GraphicAudio (Dramatized)' : ed.isUnabridged ? 'Unabridged' : 'Abridged'}
                    {ed.partCount > 1 && ' · ' + ed.partCount + ' Parts'}
                    {ed.minutes && ' · ' + formatDuration(ed.minutes * 60)}
                    <span className="block font-normal text-xs text-[var(--text-secondary)]">{ed.narrators.join(', ')}</span>
                  </span>
                </label>
              ))}
            </fieldset>
          )}

          <div className="mt-4 space-y-2.5">
            {started && <div className="text-sm">
              <progress aria-label="Listening progress" max={total} value={position} className="w-full h-2 accent-[var(--accent)]" />
              {!!chapters?.length && 'Chapter ' + (chapterAt(chapters, position) + 1) + ' of ' + chapters.length + ' · '}
              {listenedPercent(position, total)}% listened · {remainingTime(position, total, speed)} at {speed}×
            </div>}
            {offlineStatus && <p role="status" className={offlineStatus === 'Available offline' ? 'status-pill status-ready' : 'status-pill status-pending'}>
              {offlineStatus} {deviceBytes && ' · ' + deviceBytes}
            </p>}
            {pairedRequest && <p className="text-xs text-[var(--text-secondary)]">Play or Read requests both audio and ebook. Queue requests the recording.</p>}
            {blocked && <p role="status" className="text-sm">Connect to play this recording.</p>}
            {(failure || actionError) && <p role="alert" className="text-sm text-[var(--danger)]">{failure || actionError}</p>}
            {!resolvedItemId && !requestsAvailable ? (
              <p role="status" className="text-sm text-[var(--text-secondary)]">This edition is unavailable. You can still save it for later.</p>
            ) : release ? (
              <p role="status" className="font-semibold">Expected release: {release}</p>
            ) : isGrabbingThis ? (
              <div className="rounded-2xl bg-[var(--bg-surface-elevated)] border border-[var(--accent)]/30 p-4">
                <div className="flex items-center justify-between text-sm font-medium text-[var(--text-primary)] mb-2">
                  <span className="flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin text-[var(--accent)]" />
                    {activeGrab.message ?? 'Preparing audiobook…'}
                  </span>
                  {activeGrab.status === 'downloading' && (
                    <span>{activeGrab.progress}%</span>
                  )}
                </div>
                <div className="h-2 w-full rounded-full bg-[var(--bg-app)] overflow-hidden">
                  <div
                    className="h-full bg-[var(--accent)] transition-all duration-300"
                    style={{
                      width: `${
                        activeGrab.status === 'searching'
                          ? 12
                          : activeGrab.status === 'processing'
                            ? 95
                            : Math.max(15, activeGrab.progress)
                      }%`,
                    }}
                  />
                </div>
                {openReaderWhenReady && (
                  <button type="button" onClick={handlePlayClick} className="mt-2 min-h-9 text-sm font-semibold text-[var(--accent)]">
                    Play when ready
                  </button>
                )}
              </div>
            ) : (
              <button
                type="button"
                onClick={handlePlayClick}
                disabled={!!pending || blocked || offlineStatus === 'Checking files…'}
                className="disabled:opacity-60 w-full flex items-center justify-center gap-2.5 rounded-full brand-action py-3.5 text-base transition cursor-pointer"
              >
                <Play className="w-5 h-5 fill-current" />
                {pending === 'audio' ? 'Starting…' : failure ? 'Retry playback' :
                  resolvedItemId ? started ? 'Resume' : 'Play' : isFailedThis ? 'Retry request' : 'Request & play'}
              </button>
            )}

            {ebook && ebook.status !== 'ready' && (
              <p role="status" className="text-xs text-[var(--text-secondary)]">{ebookStatus(ebook)}</p>
            )}
            <div className="book-actions grid gap-2">
              <button
                type="button"
                onClick={() => onAddToQueue?.(book, selected)}
                disabled={!onAddToQueue || (!resolvedItemId && !requestsAvailable) || Boolean(release && scheduledForRelease)}
                className={`flex items-center justify-center gap-1.5 rounded-xl border py-2.5 px-3 text-xs font-semibold disabled:opacity-50 transition cursor-pointer ${
                  isInQueue
                    ? 'bg-[var(--accent-soft)] border-[var(--accent)]/40 text-[var(--accent)]'
                    : 'bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)]/40'
                }`}
              >
                <ListPlus className="w-4 h-4" />
                {isInQueue ? 'In Queue' : release ? (scheduledForRelease ? 'Queued for release' : 'Queue on release') : resolvedItemId ? '+ Queue' : 'Request & queue'}
              </button>
              <button
                type="button"
                onClick={() => onToggleSave?.(book)}
                disabled={!onToggleSave}
                className={`flex items-center justify-center gap-1.5 rounded-xl border py-2.5 px-3 text-xs font-semibold disabled:opacity-50 transition cursor-pointer ${
                  isSaved
                    ? 'bg-[var(--accent-soft)] border-[var(--accent)]/40 text-[var(--accent)]'
                    : 'bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)]/40'
                }`}
              >
                <Bookmark
                  className={`w-4 h-4 ${isSaved ? 'fill-current' : ''}`}
                />
                {isSaved ? 'Saved for later' : 'Save for later'}
              </button>
              {onReadAlong && <button type="button" className="player-sheet-button text-xs text-[var(--accent)]"
                disabled={!!pending || blocked} onClick={async () => {
                  setPending('audio');
                  try { await onReadAlong(); } finally { setPending(undefined); }
                }}>Read along</button>}
              {onImportAndRead && (ebook || resolvedItemId || (!release && selected.asins.length > 0)) && (
                <button
                  type="button"
                  onClick={() => void runAction('ebook')} disabled={!!pending || (offline && ebook?.status !== 'ready')}
                  className="flex items-center justify-center gap-1.5 rounded-xl border py-2.5 px-3 text-xs font-semibold disabled:opacity-50 transition cursor-pointer bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)]/40"
                >
                  <BookOpen className="w-4 h-4" />
                  {pending === 'ebook' ? 'Requesting…' : ebook?.status === 'ready' ? onReadAlong ? 'Read silently' : 'Read' :
                    ebook && ebook.status !== 'searching' ? 'Retry ebook' : 'Import & Read'}
                </button>
              )}
              {resolvedItemId && downloading && (
                <button type="button" className="player-sheet-button text-sm" disabled={!onCancelDownload}
                  onClick={() => onCancelDownload?.(resolvedItemId)}>
                  {onCancelDownload ? 'Cancel download' : 'Downloading'} · {downloadProgress}%
                </button>
              )}
              {resolvedItemId && !downloading && (!isDownloaded || broken || repairText) && (
                <button type="button" disabled={!onDownload || downloadBusy || offline}
                  onClick={() => onDownload?.(resolvedItemId)} className="player-sheet-button flex items-center gap-2 justify-center text-xs">
                  <Download className="size-4 shrink-0" />
                  {broken || repairText ? 'Repair download' : downloadProgress > 0 ? 'Resume download (' + downloadProgress + '%)' : 'Download to device'}
                </button>
              )}
              {resolvedItemId && isDownloaded && !downloading && onRemoveDownload && (
                <button type="button" className="player-sheet-button text-xs text-[var(--danger)]"
                  onClick={() => onRemoveDownload(resolvedItemId)}>Remove download</button>
              )}
            </div>
            {ebook?.status === 'ready' && !onReadAlong && resolvedItemId &&
              <p className="text-xs text-[var(--text-secondary)]">No verified passage match. Switching formats estimates your place.</p>}
            {isSaved && <p role="status" className="text-xs text-[var(--text-secondary)]">Saved → For later</p>}
            {resolvedItemId && <button type="button" aria-expanded={more} className="text-sm font-semibold text-[var(--accent)]"
              onClick={() => setMore(!more)}>More actions</button>}
            {resolvedItemId && more && (
              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleProgressAction('finish')}
                  disabled={progressBusy !== null}
                  className="flex items-center justify-center gap-1.5 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] py-2.5 px-3 text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent)]/40 disabled:opacity-50 transition cursor-pointer"
                >
                  {progressBusy === 'finish' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                  Mark Finished
                </button>
                <button
                  type="button"
                  onClick={() => setResetting(true)}
                  disabled={progressBusy !== null}
                  className="flex items-center justify-center gap-1.5 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] py-2.5 px-3 text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent)]/40 disabled:opacity-50 transition cursor-pointer"
                >
                  {progressBusy === 'reset' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="w-3.5 h-3.5" />
                  )}
                  Reset Progress
                </button>
              </div>
            )}

            {progressNotice && (
              <p className="text-xs font-medium text-[var(--success)] text-center">
                {progressNotice}
              </p>
            )}
            {progressError && (
              <p className="text-xs font-medium text-[var(--danger)] text-center">
                {progressError}
              </p>
            )}

            {!release && isFailedThis && (
              <div role="alert" className="mt-3 rounded-xl status-error p-3 flex items-start gap-2.5 text-xs">
                <AlertCircle className="w-4 h-4 text-[var(--danger)] shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium">{activeGrab.message}</p>
                  {editions.length > 1 && (
                    <p className="opacity-80 mt-0.5">
                      Try another recording or retry this request.
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>

          {book.summary && (
            <div className="mt-6">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] mb-2">
                Synopsis
              </h3>
              <div
                className="text-sm text-[var(--text-secondary)] leading-relaxed space-y-2"
                dangerouslySetInnerHTML={{ __html: book.summary }}
              />
            </div>
          )}

          <dl className="mt-6 pt-5 border-t border-[var(--border-subtle)] grid grid-cols-2 gap-x-4 gap-y-3.5">
            {selected.releaseDate && (
              <div>
                <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Released
                </dt>
                <dd className="mt-0.5 text-sm text-[var(--text-primary)]">
                  {formatReleaseDate(selected.releaseDate)}
                </dd>
              </div>
            )}
            {(book.genres?.length ?? 0) > 0 && (
              <div className="col-span-2">
                <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Genre
                </dt>
                {book.genres!.some((g) => g.includes('>')) ? (
                  <dd className="mt-1 flex flex-col gap-1 text-sm text-[var(--text-primary)]">
                    {book.genres!.map((genrePath) => {
                      const segments = splitGenreSegments(genrePath);
                      return (
                        <div
                          key={genrePath}
                          className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5"
                        >
                          {segments.map((segment, idx) => (
                            <span
                              key={`${genrePath}-${segment}-${idx}`}
                              className="inline-flex items-center gap-1.5"
                            >
                              {idx > 0 && (
                                <span
                                  aria-hidden="true"
                                  className="text-[var(--text-muted)]"
                                >
                                  ›
                                </span>
                              )}
                              <button
                                type="button"
                                aria-label={`Genre: ${segment}`}
                                onClick={() => onSelectGenre?.(segment)}
                                className="text-[var(--accent)] hover:underline text-left cursor-pointer"
                              >
                                {segment}
                              </button>
                            </span>
                          ))}
                        </div>
                      );
                    })}
                  </dd>
                ) : (
                  <dd className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm text-[var(--text-primary)]">
                    {book.genres!.map((genre, idx) => (
                      <span
                        key={genre}
                        className="inline-flex items-baseline"
                      >
                        <button
                          type="button"
                          aria-label={`Genre: ${genre}`}
                          onClick={() => onSelectGenre?.(genre)}
                          className="text-[var(--accent)] hover:underline text-left cursor-pointer"
                        >
                          {genre}
                        </button>
                        {idx < book.genres!.length - 1 && (
                          <span aria-hidden="true">,</span>
                        )}
                      </span>
                    ))}
                  </dd>
                )}
              </div>
            )}
            {(selected.publisher ?? book.publisher) && (() => {
              const publisher = (selected.publisher ?? book.publisher)!;
              return (
                <div>
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Publisher
                  </dt>
                  <dd className="mt-0.5 text-sm text-[var(--text-primary)]">
                    <button
                      type="button"
                      aria-label={`Publisher: ${publisher}`}
                      onClick={() => onSelectPublisher?.(publisher)}
                      className="text-[var(--accent)] hover:underline text-left cursor-pointer"
                    >
                      {publisher}
                    </button>
                  </dd>
                </div>
              );
            })()}
            {book.rating != null && (
              <div>
                <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Rating
                </dt>
                <dd className="mt-0.5 inline-flex items-center gap-1 text-sm text-[var(--text-primary)]">
                  <Star className="w-3.5 h-3.5 fill-current text-[var(--accent)]" aria-hidden="true" />
                  <span>{book.rating}</span>
                </dd>
              </div>
            )}
            {selected.asins.length > 0 && (
              <div>
                <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  ASIN
                </dt>
                <dd className="mt-0.5 font-mono text-xs text-[var(--text-secondary)]">
                  {selected.asins.join(', ')}
                </dd>
              </div>
            )}
          </dl>
        </div>
      </div>
    </dialog>
  );
}
