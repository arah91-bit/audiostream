import { ConfirmDialog } from './ConfirmDialog';
import { ebookStatus } from '../ebookStatus';
import type { EbookImport } from '@audiostream/shared';
import { ReportProblem } from './Reports';
import { CatalogAttribution } from './CatalogAttribution';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  Bookmark,
  Check,
  CheckCircle2,
  Clock,
  Download,
  EyeOff,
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
  grabMatchesEdition,
  isSameEdition,
  splitGenreSegments,
  type AudioTrack,
  type CatalogBook,
  type Chapter,
  type Edition,
  type GrabJob,
  type GoogleBooksMetadata,
} from '@audiostream/shared';
import { api, formatDuration } from '../api';
import { BookChapterList } from './BookChapterList';
import { BookSynopsis } from './BookSynopsis';
import { BookNotes, bookNoteId, type BookNotesSync } from './BookNotes';
import { ListeningSessionHistory } from './ListeningSessionHistory';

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

const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });

interface Props {
  bookNotesSync?: BookNotesSync;
  book: CatalogBook;
  googleBooks?: GoogleBooksMetadata;
  listenerId?: string;
  initialEdition?: Edition;
  activeGrab: GrabJob | null;
  readyNotice?: ReactNode;
  onClose: () => void;
  launcher?: HTMLButtonElement;
  onPlayLibraryItem: (itemId: string) => void;
  onGrabEdition: (title: string, edition: Edition, explicit?: boolean) => void;
  onSelectEdition?: () => void;
  onImportAndSave?: (title: string, edition: Edition) => void;
  onImportAndRead?: (title: string, edition: Edition) => void;
  ebook?: EbookImport;
  onSelectAuthor?: (authorName: string) => void;
  onSelectSeries?: (seriesTitle: string) => void;
  onSelectNarrator?: (narratorName: string) => void;
  onSelectGenre?: (genreName: string) => void;
  onSelectPublisher?: (publisherName: string) => void;
  onAddToQueue?: (book: CatalogBook, edition: Edition) => void;
  isInQueue?: boolean;
  onToggleSave?: (book: CatalogBook) => void;
  isSaved?: boolean;
  onDownload?: (itemId: string) => void;
  onRemoveDownload?: (itemId: string) => void;
  onCancelDownload?: () => void;
  isDownloaded?: boolean;
  isOnline?: boolean;
  downloading?: boolean;
  downloadProgress?: number;
  offlineChapters?: Chapter[];
  offlineTracks?: AudioTrack[];
  onProgressUpdated?: (
    itemId: string,
    update: { isFinished: boolean }
  ) => void;
  onRemovedFromContinueListening?: (itemId: string) => void;
  personalRating?: number | null;
  onRate?: (book: CatalogBook, rating: number | null) => void;
}

export function BookDetailModal({
  bookNotesSync,
  book,
  googleBooks,
  listenerId,
  initialEdition,
  activeGrab,
  readyNotice,
  onClose,
  launcher,
  onPlayLibraryItem,
  onGrabEdition,
  onSelectEdition,
  onImportAndSave,
  onImportAndRead,
  ebook,
  onSelectAuthor,
  onSelectSeries,
  onSelectNarrator,
  onSelectGenre,
  onSelectPublisher,
  onAddToQueue,
  isInQueue = false,
  onToggleSave,
  isSaved = false,
  onDownload,
  onRemoveDownload,
  onCancelDownload,
  isDownloaded = false,
  isOnline = true,
  downloading = false,
  downloadProgress = 0,
  offlineChapters,
  offlineTracks,
  onProgressUpdated,
  onRemovedFromContinueListening,
  personalRating = null,
  onRate,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    closeRef.current?.focus();

    return () => {
      dialog.close?.();
      if (launcher?.isConnected) launcher.focus({ preventScroll: true });
    };
  }, [launcher]);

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
  const initialEditionIndex = bookEditions.findIndex((edition) =>
    isSameEdition(edition, initialEdition ?? book.defaultEdition));
  const editions = initialEdition && initialEditionIndex === -1
    ? [initialEdition, ...bookEditions]
    : bookEditions;
  const [explicitEdition, setExplicitEdition] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(Math.max(0, initialEditionIndex));
  const [resetting, setResetting] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const [progressBusy, setProgressBusy] = useState<
    'finish' | 'reset' | 'hide' | null
  >(null);
  const [progressNotice, setProgressNotice] = useState<string | null>(null);
  const [progressError, setProgressError] = useState<string | null>(null);

  const selected = editions[selectedIdx] ?? book.defaultEdition;

  const resolvedItemId = getEditionLibraryItemId(book, selected);
  const canImport = selected.asins.length > 0 ||
    Boolean(selected.sources?.length);

  const isGrabbingThis =
    !resolvedItemId &&
    activeGrab !== null &&
    grabMatchesEdition(activeGrab, selected) &&
    activeGrab.status !== 'failed' &&
    activeGrab.status !== 'ready';

  const isFailedThis =
    !resolvedItemId &&
    activeGrab !== null &&
    grabMatchesEdition(activeGrab, selected) &&
    activeGrab.status === 'failed';

  function handlePlayClick() {
    if (resolvedItemId) {
      onPlayLibraryItem(resolvedItemId);
    } else if (canImport) {
      if (explicitEdition) onGrabEdition(book.title, selected, true);
      else onGrabEdition(book.title, selected);
    }
  }

  async function handleProgressAction(action: 'finish' | 'reset' | 'hide') {
    if (!resolvedItemId || progressBusy) return;
    setProgressBusy(action);
    setProgressNotice(null);
    setProgressError(null);
    try {
      if (action === 'finish') {
        await api.markFinished(resolvedItemId, Date.now(), listenerId);
        setProgressNotice('Marked as finished');
        onProgressUpdated?.(resolvedItemId, { isFinished: true });
      } else if (action === 'reset') {
        await api.resetProgress(resolvedItemId, Date.now(), listenerId);
        setProgressNotice('Progress reset');
        onProgressUpdated?.(resolvedItemId, { isFinished: false });
      } else {
        await api.removeFromContinueListening(resolvedItemId);
        setProgressNotice('Removed from Continue Listening');
        onRemovedFromContinueListening?.(resolvedItemId);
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
          {readyNotice && (
            <div className="mb-4 rounded-xl border border-[var(--border-subtle)] px-2 text-sm font-medium">
              {readyNotice}
            </div>
          )}
          <div className="flex gap-4 items-start">
            <img
              src={selected.coverUrl ?? book.coverUrl ?? '/icon.svg'}
              alt=""
              className="w-28 h-28 sm:w-32 sm:h-32 rounded-2xl object-cover shadow-lg bg-[var(--bg-surface-elevated)] shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap gap-1.5 mb-2">
                {resolvedItemId ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)]">
                    <CheckCircle2 className="w-3 h-3" /> In Library
                  </span>
                ) : canImport && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] border border-[var(--accent)]/30 px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent)]">
                    <Sparkles className="w-3 h-3" /> On Demand
                  </span>
                )}
                {selected.isGraphicAudio && (
                  <span className="rounded-full bg-purple-500/15 border border-purple-400/30 px-2.5 py-0.5 text-[11px] font-medium text-purple-400">
                    GraphicAudio
                    {selected.partCount > 1
                      ? ` · ${selected.partCount} Parts`
                      : ''}
                  </span>
                )}
              </div>

              <h2 id={titleId} className="text-xl font-bold text-[var(--text-primary)] leading-snug">
                {book.title}
              </h2>
              {book.subtitle && (
                <p className="text-xs text-[var(--text-muted)] mt-0.5">
                  {book.subtitle}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-1">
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
                <div className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--text-secondary)]">
                  {selected.narrators.map((name, index) => (
                    <button type="button" key={name} className="text-left hover:underline"
                      onClick={() => onSelectNarrator?.(name)}>
                      {index === 0 ? `Narrated by ${name}` : name}
                    </button>
                  ))}
                </div>
              )}
              <CatalogAttribution editions={[book.defaultEdition, ...book.editions]} />
              {selected.minutes && (
                <p className="text-xs text-[var(--text-muted)] mt-0.5">
                  {formatDuration(selected.minutes * 60)}
                </p>
              )}
            </div>
          </div>

          <div className="mt-5 space-y-2.5">
            {isGrabbingThis ? (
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
              </div>
            ) : resolvedItemId || canImport ? (
              <button
                type="button"
                onClick={handlePlayClick}
                className="w-full flex items-center justify-center gap-2.5 rounded-2xl bg-[var(--accent)] hover:opacity-90 text-[var(--accent-contrast)] font-bold py-3.5 text-base shadow-lg transition cursor-pointer"
              >
                <Play className="w-5 h-5 fill-current" />
                {resolvedItemId ? 'Play' : 'Import & Play'}
              </button>
            ) : (
              <p className="text-sm text-[var(--text-secondary)]">Import is unavailable for this recording.</p>
            )}

            {ebook && ebook.status !== 'ready' && (
              <p role="status" className="text-xs text-[var(--text-secondary)]">{ebookStatus(ebook)}</p>
            )}
            <div className="book-actions grid gap-2">
              <button
                type="button"
                onClick={() => onAddToQueue?.(book, selected)}
                disabled={!onAddToQueue || (!resolvedItemId && !canImport)}
                className={`flex items-center justify-center gap-1.5 rounded-xl border py-2.5 px-3 text-xs font-semibold disabled:opacity-50 transition cursor-pointer ${
                  isInQueue
                    ? 'bg-[var(--accent-soft)] border-[var(--accent)]/40 text-[var(--accent)]'
                    : 'bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)]/40'
                }`}
              >
                <ListPlus className="w-4 h-4" />
                {isInQueue ? 'In Queue' : '+ Queue'}
              </button>
              <button
                type="button"
                onClick={() => onToggleSave?.(isSameEdition(selected, book.defaultEdition) ? book : {
                  ...book,
                  defaultEdition: selected,
                  libraryItemId: resolvedItemId,
                  progress: undefined,
                })}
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
                {isSaved ? 'Saved' : 'Save'}
              </button>
              {(ebook || resolvedItemId || (canImport && selected.primaryAsin)) && onImportAndRead && (
                <button
                  type="button"
                  onClick={() => onImportAndRead(book.title, selected)}
                  className="flex items-center justify-center gap-1.5 rounded-xl border py-2.5 px-3 text-xs font-semibold disabled:opacity-50 transition cursor-pointer bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)]/40"
                >
                  <Download className="w-4 h-4" />
                  {ebook?.status === 'ready' ? 'Read' : ebook && ebook.status !== 'searching' ? 'Retry ebook' : 'Import & Read'}
                </button>
              )}
              {!resolvedItemId && onImportAndSave && (
                <button type="button" disabled={!canImport || isGrabbingThis}
                  onClick={() => onImportAndSave(book.title, selected)}
                  className="flex items-center justify-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-2.5 text-xs font-semibold disabled:opacity-50">
                  <Download className="size-4" /> Import &amp; Save
                </button>
              )}
              {resolvedItemId && (
                <button
                  type="button"
                  onClick={() => {
                    if (downloading) {
                      onCancelDownload?.();
                    } else if (isDownloaded && onRemoveDownload) {
                      onRemoveDownload(resolvedItemId);
                    } else {
                      onDownload?.(resolvedItemId);
                    }
                  }}
                  disabled={
                    downloading ? !onCancelDownload : !onDownload && !onRemoveDownload
                  }
                  aria-label={
                    downloading && onCancelDownload
                      ? `Cancel offline download (${downloadProgress}%)`
                      : undefined
                  }
                  className={`flex items-center justify-center gap-1.5 rounded-xl border py-2.5 px-3 text-xs font-semibold disabled:opacity-50 transition cursor-pointer ${
                    isDownloaded
                      ? 'bg-emerald-500/15 border-emerald-500/30 text-[var(--text-primary)]'
                      : 'bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)]/40'
                  }`}
                >
                  {downloading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      {downloadProgress > 0 ? `${downloadProgress}%` : 'Saving…'}
                      {onCancelDownload && ' · Cancel'}
                    </>
                  ) : isDownloaded ? (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      Available offline
                    </>
                  ) : (
                    <>
                      <Download className="w-4 h-4" />
                      {downloadProgress > 0 ? `Resume download (${downloadProgress}%)` : 'Download'}
                    </>
                  )}
                </button>
              )}
            </div>

            {resolvedItemId && (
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
                <button
                  type="button"
                  onClick={() => void handleProgressAction('hide')}
                  disabled={progressBusy !== null}
                  className="col-span-2 flex items-center justify-center gap-1.5 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] py-2.5 px-3 text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent)]/40 disabled:opacity-50 transition cursor-pointer"
                >
                  {progressBusy === 'hide' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <EyeOff className="w-3.5 h-3.5" />
                  )}
                  Remove from Continue Listening
                </button>
              </div>
            )}

            {resolvedItemId && (
              <>
                <BookChapterList
                  key={`chapters-${resolvedItemId}`}
                  itemId={resolvedItemId}
                  partCount={selected.partCount}
                  isOnline={isOnline}
                  initialChapters={offlineChapters}
                  initialTracks={offlineTracks}
                />
                <ListeningSessionHistory
                  key={resolvedItemId}
                  itemId={resolvedItemId}
                  isOnline={isOnline}
                />
              </>
            )}

            {progressNotice && (
              <p role="status" className="text-xs font-medium text-[var(--text-primary)] text-center">
                {progressNotice}
              </p>
            )}
            {progressError && (
              <p role="alert" className="text-xs font-medium text-[var(--text-primary)] text-center">
                {progressError}
              </p>
            )}

            {onRate && (
              <div className="rounded-2xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--text-secondary)]">
                  Your Rating
                </span>
                <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Your personal rating">
                  {[1, 2, 3, 4, 5].map((star) => {
                    const active = personalRating != null && star <= personalRating;
                    const exact = personalRating === star;
                    return (
                      <button
                        key={star}
                        type="button"
                        aria-label={star === 1 ? 'Rate 1 star' : `Rate ${star} stars`}
                        aria-pressed={exact}
                        onClick={() => onRate(book, star)}
                        className="grid size-[40px] place-items-center rounded-lg hover:bg-[var(--bg-surface)] cursor-pointer transition"
                      >
                        <Star
                          className={`w-4 h-4 ${
                            active
                              ? 'fill-current text-[var(--accent)]'
                              : 'text-[var(--text-muted)]'
                          }`}
                          aria-hidden="true"
                        />
                      </button>
                    );
                  })}
                  {personalRating != null && (
                    <button
                      type="button"
                      onClick={() => onRate(book, null)}
                      aria-label="Clear rating"
                      className="ml-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] underline cursor-pointer"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
            )}

            {isFailedThis && activeGrab.queuedForDownload && (
              <div role="status" className="mt-3 flex items-start gap-2.5 rounded-xl border border-[var(--border-subtle)] p-3 text-xs text-[var(--text-primary)]">
                <Clock className="h-4 w-4 shrink-0" />
                <p>{activeGrab.message}</p>
              </div>
            )}

            {isFailedThis && !activeGrab.queuedForDownload && (
              <div className="mt-3 rounded-xl bg-red-500/10 border border-red-500/30 p-3 flex items-start gap-2.5 text-xs text-[var(--text-primary)]">
                <AlertCircle className="w-4 h-4 text-[var(--text-primary)] shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium">{activeGrab.message}</p>
                  {editions.length > 1 && (
                    <p className="opacity-80 mt-0.5">
                      Try selecting another edition below.
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>

          {editions.length > 0 && (
            <div className="mt-6">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] mb-2.5">
                Edition ({editions.length})
              </h3>
              <div className="space-y-2">
                {editions.map((ed, idx) => (
                  <button
                    key={ed.id ?? ed.primaryAsin}
                    type="button"
                    onClick={() => {
                      if (idx !== selectedIdx) onSelectEdition?.();
                      setExplicitEdition(true);
                      setSelectedIdx(idx);
                    }}
                    className={`w-full text-left rounded-xl p-3 border transition cursor-pointer ${
                      idx === selectedIdx
                        ? 'bg-[var(--accent-soft)] border-[var(--accent)]/60 text-[var(--text-primary)]'
                        : 'bg-[var(--bg-surface-elevated)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent)]/30'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium truncate">
                        {ed.sources?.some((source) => source.provider === 'librivox' || source.provider === 'hardcover')
                          ? ed.title
                          : ed.isGraphicAudio
                            ? 'GraphicAudio (Dramatized)'
                            : ed.isUnabridged
                              ? 'Unabridged'
                              : ed.abridgmentKnown === false ? 'Recording' : 'Abridged'}
                        {ed.language && /^[a-z]{2}$/.test(ed.language)
                          ? ` · ${languageNames.of(ed.language)}`
                          : ''}
                        {ed.partCount > 1 ? ` · ${ed.partCount} Parts` : ''}
                      </span>
                      {ed.minutes && (
                        <span className="text-xs text-[var(--text-muted)] shrink-0">
                          {formatDuration(ed.minutes * 60)}
                        </span>
                      )}
                    </div>
                    {ed.narrators.length > 0 && (
                      <p className="text-xs text-[var(--text-muted)] mt-0.5 truncate">
                        {ed.narrators.join(', ')}
                      </p>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {book.summary && <BookSynopsis summary={book.summary} />}

          <section className="mt-6 space-y-2">
            <button type="button" aria-expanded={showNotes} onClick={() => setShowNotes((show) => !show)} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm font-semibold cursor-pointer">Notes</button>
            {showNotes && <BookNotes key={book.id} bookId={bookNoteId(book)} sync={bookNotesSync} />}
          </section>

          {googleBooks && (
            <div className="mt-6 space-y-2 text-sm text-[var(--text-secondary)]">
              {!book.summary && googleBooks.description && (
                <>
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">Synopsis</h3>
                  <p className="whitespace-pre-line leading-relaxed">{googleBooks.description}</p>
                </>
              )}
              <a
                className="flex w-fit flex-wrap items-center gap-2 font-semibold text-[var(--accent)] underline"
                href={`https://books.google.com/books/about/?id=${encodeURIComponent(googleBooks.volumeId)}`}
                target="_blank"
                rel="noreferrer"
              >
                <img src="https://books.google.com/googlebooks/images/poweredby.png" alt="Powered by Google" />
                View book on Google Books
              </a>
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
          <ReportProblem key={book.id} title={book.title} recording={selected.id ?? selected.libraryItemId ?? selected.primaryAsin ?? book.id} />

        </div>
      </div>
    </dialog>
  );
}
